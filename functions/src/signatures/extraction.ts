import { createHash } from "node:crypto";
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { notFound, precondition } from "../lib/errors";
import { recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { writeAudit } from "../lib/audit";
import { requireSignatureAppCheck, signatureCallableOptions, signatureSettingsRef } from "./mode";
import { signatureRestoreHold } from "./lifecycle";
import { signatureConsentRef, signatureIdSchema } from "./libraryData";
import {
  extractSignaturePixels, prepareSignaturePhoto, SIGNATURE_PROCESSING_VERSION, signaturePhotoSchema,
} from "./image";
import {
  approvedSignatureModel, signatureFakeEnabled, signatureInferUrl,
  SIGNATURE_CALLER_SA, SIGNATURE_INFER_MAX_MS, SIGNATURE_MODEL_VERSION, SIGNATURE_NOTICE_VERSION,
} from "./aiConfig";
import { readSignatureAi, readSignatureConsent, recheckSignatureStaff, requireSignatureStaff } from "./settings";
import { chargeSignatureInference } from "./quota";
import { locateSignature } from "./inferClient";

const PREVIEW_MS = 15 * 60_000;
const COMMIT_RESERVE_MS = 5000;
type State = "preparing" | "running" | "done" | "failed" | "cancelled" | "saved";

interface ExtractionOperation {
  purpose: "extract";
  accountId: string;
  holderRound: number;
  uid: string;
  state: State;
  leaseUntil: Timestamp;
  expiresAt: Timestamp;
  modeGeneration: number;
  aiGeneration: number;
  consentGeneration: number;
  noticeVersion: string;
  processingVersion: string;
  modelVersion: string;
  photoHash?: string;
  photoBytes?: number;
  png?: Buffer;
  hash?: string;
  reason?: string;
}

type ExtractionResult =
  | { status: "pending"; expiresAt: number }
  | { status: "done"; pngBase64: string; expiresAt: number }
  | { status: "failed" | "cancelled"; reason: string };

const extractionRef = (operationId: string) => db.collection("signatureOperations").doc(operationId);

async function context(tx: Transaction, s: StaffSession, holderRound: number) {
  const [ai, consent] = await Promise.all([readSignatureAi(tx), readSignatureConsent(tx, s.accountId, holderRound)]);
  return { ai, consent };
}
type Context = Awaited<ReturnType<typeof context>>;

function consentCurrent({ ai, consent }: Context) {
  return ai.enabled && consent.agreed && consent.noticeVersion === ai.noticeVersion;
}

function isCurrent(op: ExtractionOperation, c: Context) {
  return consentCurrent(c) && op.processingVersion === SIGNATURE_PROCESSING_VERSION &&
    op.modelVersion === SIGNATURE_MODEL_VERSION && op.modeGeneration === c.ai.modeGeneration &&
    op.aiGeneration === c.ai.aiGeneration && op.consentGeneration === c.consent.generation &&
    op.noticeVersion === c.ai.noticeVersion;
}

function belongs(op: ExtractionOperation | undefined, s: StaffSession, holderRound: number): op is ExtractionOperation {
  return op?.purpose === "extract" && op.accountId === s.accountId && op.holderRound === holderRound && op.uid === s.uid;
}

function response(op: ExtractionOperation, c: Context, nowMs: number): ExtractionResult {
  if (op.state === "cancelled") return { status: "cancelled", reason: "signature_extraction_cancelled" };
  if (!isCurrent(op, c)) return { status: "failed", reason: "signature_extraction_changed" };
  if (op.expiresAt.toMillis() <= nowMs || op.state === "saved") return { status: "failed", reason: "signature_extraction_expired" };
  if (op.state === "failed") return { status: "failed", reason: op.reason ?? "signature_extraction_failed" };
  if (op.state === "done" && op.png) return { status: "done", pngBase64: op.png.toString("base64"), expiresAt: op.expiresAt.toMillis() };
  if (op.leaseUntil.toMillis() <= nowMs) return { status: "failed", reason: "signature_extraction_expired" };
  return { status: "pending", expiresAt: op.leaseUntil.toMillis() };
}

export async function getSavableExtraction(tx: Transaction, s: StaffSession, holderRound: number, operationId: string) {
  const ref = extractionRef(operationId);
  const [snap, c] = await Promise.all([tx.get(ref), context(tx, s, holderRound)]);
  const op = snap.data() as ExtractionOperation | undefined;
  if (!belongs(op, s, holderRound) || op.state !== "done" || !op.png || !op.hash ||
    !isCurrent(op, c) || op.expiresAt.toMillis() <= Date.now()) {
    precondition("signature_extraction_expired");
  }
  return { ref, png: op.png, hash: op.hash };
}

export function markExtractionSaved(tx: Transaction, ref: FirebaseFirestore.DocumentReference) {
  tx.update(ref, {
    state: "saved",
    png: FieldValue.delete(),
    hash: FieldValue.delete(),
    expiresAt: Timestamp.fromMillis(Date.now() + PREVIEW_MS),
  });
}

export const setMySignatureConsentDef = defineCallable({
  schema: z.object({ noticeVersion: z.string().min(1).max(40), agreed: z.boolean() }).strict(),
  options: signatureCallableOptions,
}, async ({ noticeVersion, agreed }, req) => {
  const s = await requireSignatureStaff(req);
  return db.runTransaction(async (tx) => {
    const holderRound = await recheckSignatureStaff(tx, s);
    const { ai, consent } = await context(tx, s, holderRound);
    if (noticeVersion !== ai.noticeVersion) precondition("signature_notice_changed");
    if (agreed && !ai.enabled) precondition("signature_ai_disabled");
    if (consent.agreed !== agreed || consent.noticeVersion !== noticeVersion) {
      tx.set(signatureConsentRef(s.accountId, holderRound), {
        agreed, noticeVersion, generation: consent.generation + 1, updatedAt: FieldValue.serverTimestamp(),
      });
    }
    return { agreed, noticeVersion };
  });
});

export const configureSignatureAiDef = defineCallable({
  schema: z.object({ enabled: z.boolean() }).strict(),
  options: signatureCallableOptions,
}, async ({ enabled }, req) => {
  requireSignatureAppCheck(req);
  const s = await requireStaff(req, { types: ["admin"] });
  if (enabled && !(signatureFakeEnabled() || (approvedSignatureModel() && signatureInferUrl()))) precondition("signature_ai_unavailable");
  return db.runTransaction(async (tx) => {
    if (signatureRestoreHold()) precondition("signature_restore_hold");
    await recheckStaffInTx(tx, s);
    const ai = await readSignatureAi(tx);
    const ref = signatureSettingsRef();
    const current = (await tx.get(ref)).data();
    const changed = (current?.aiEnabled === true) !== enabled || ai.noticeVersion !== SIGNATURE_NOTICE_VERSION;
    const generation = ai.aiGeneration + Number(changed);
    if (changed) {
      tx.set(ref, { aiEnabled: enabled, aiGeneration: generation, noticeVersion: SIGNATURE_NOTICE_VERSION }, { merge: true });
      writeAudit(tx, { action: "signature.ai_configure", actor: { accountId: s.accountId, authUid: s.uid },
        target: ref.path, details: { enabled, generation } });
    }
    return { enabled, generation, noticeVersion: SIGNATURE_NOTICE_VERSION };
  });
});

const requestSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("start"), operationId: signatureIdSchema, photoBase64: signaturePhotoSchema }).strict(),
  z.object({ mode: z.literal("status"), operationId: signatureIdSchema }).strict(),
  z.object({ mode: z.literal("cancel"), operationId: signatureIdSchema }).strict(),
]);

export const extractMySignatureDef = defineCallable({
  schema: requestSchema,
  options: { ...signatureCallableOptions, serviceAccount: SIGNATURE_CALLER_SA, secrets: [],
    memory: "512MiB", timeoutSeconds: 25, concurrency: 2, maxInstances: 4 },
}, async (data, req): Promise<ExtractionResult> => {
  req.rawRequest?.res?.set("Cache-Control", "private, no-store");
  const deadlineAt = Date.now() + SIGNATURE_INFER_MAX_MS;
  const s = await requireSignatureStaff(req);
  const ref = extractionRef(data.operationId);
  const reserved = await db.runTransaction(async (tx) => {
    const holderRound = await recheckSignatureStaff(tx, s);
    const snap = await tx.get(ref);
    const op = snap.data() as ExtractionOperation | undefined;
    if (op && !belongs(op, s, holderRound)) notFound("signature_extraction_not_found");
    if (data.mode === "cancel") {
      if (op && op.state !== "cancelled" && op.state !== "saved") tx.update(ref, {
        state: "cancelled", png: FieldValue.delete(), hash: FieldValue.delete(), expiresAt: Timestamp.fromMillis(Date.now() + PREVIEW_MS),
      });
      // Cancel may race with the original start's reserve transaction. A tombstone prevents a later model call.
      if (!op) tx.create(ref, {
        purpose: "extract", accountId: s.accountId, holderRound, uid: s.uid, state: "cancelled",
        expiresAt: Timestamp.fromMillis(Date.now() + PREVIEW_MS),
      });
      return { existing: { status: "cancelled", reason: "signature_extraction_cancelled" } as const };
    }
    const c = await context(tx, s, holderRound);
    if (op) return { existing: response(op, c, Date.now()) };
    if (data.mode !== "start") notFound("signature_extraction_not_found");
    if (!c.ai.enabled) precondition("signature_ai_disabled");
    if (!consentCurrent(c)) precondition("signature_consent_required");
    tx.create(ref, {
      purpose: "extract", accountId: s.accountId, holderRound, uid: s.uid, state: "preparing",
      leaseUntil: Timestamp.fromMillis(deadlineAt + COMMIT_RESERVE_MS),
      expiresAt: Timestamp.fromMillis(deadlineAt + PREVIEW_MS),
      modeGeneration: c.ai.modeGeneration, aiGeneration: c.ai.aiGeneration,
      consentGeneration: c.consent.generation, noticeVersion: c.ai.noticeVersion,
      processingVersion: SIGNATURE_PROCESSING_VERSION, modelVersion: SIGNATURE_MODEL_VERSION,
    } satisfies ExtractionOperation);
    return { existing: null };
  });
  if (reserved.existing) return reserved.existing;
  if (data.mode !== "start") notFound("signature_extraction_not_found");

  async function current(tx: Transaction) {
    const holderRound = await recheckSignatureStaff(tx, s);
    const [row, c] = await Promise.all([tx.get(ref), context(tx, s, holderRound)]);
    const op = row.data() as ExtractionOperation | undefined;
    if (!belongs(op, s, holderRound)) notFound("signature_extraction_not_found");
    return { op, c, holderRound };
  }

  async function finish(state: "done" | "failed", value: { png: Buffer; hash: string } | string): Promise<ExtractionResult> {
    return db.runTransaction(async (tx) => {
      const { op, c } = await current(tx);
      const now = Date.now();
      if (op.state !== "preparing" && op.state !== "running") return response(op, c, now);
      if (!isCurrent(op, c) || now >= op.leaseUntil.toMillis()) return response(op, c, now);
      const result = { ...op, state, expiresAt: Timestamp.fromMillis(now + PREVIEW_MS) };
      if (typeof value === "string") {
        tx.update(ref, { state, reason: value, expiresAt: result.expiresAt });
        return response({ ...result, reason: value }, c, now);
      }
      tx.update(ref, { state, ...value, expiresAt: result.expiresAt });
      return response({ ...result, ...value }, c, now);
    });
  }

  let photo: Awaited<ReturnType<typeof prepareSignaturePhoto>>;
  try {
    photo = await prepareSignaturePhoto(data.photoBase64);
  } catch {
    return finish("failed", "signature_image_invalid");
  }
  // Creation reserved only the key. Charge once in the same transition that approves the external call.
  const charged = await db.runTransaction(async (tx) => {
    const { op, c, holderRound } = await current(tx);
    const now = Date.now();
    if (op.state !== "preparing" || !isCurrent(op, c)) return { response: response(op, c, now) };
    const reason = deadlineAt <= now ? "signature_extraction_timeout" :
      await chargeSignatureInference(tx, s.accountId, holderRound, now) ? null : "signature_ai_quota";
    if (reason) {
      tx.update(ref, { state: "failed", reason });
      return { response: { status: "failed", reason } as const };
    }
    tx.update(ref, {
      state: "running", approvedAt: Timestamp.fromMillis(now),
      photoHash: createHash("sha256").update(photo.jpeg).digest("hex"), photoBytes: photo.jpeg.length,
    });
    return { response: null };
  });
  if (charged.response) return charged.response;

  const answer = await locateSignature(photo, deadlineAt);
  if (answer.code !== "ok" || !answer.box) {
    return finish("failed", answer.code === "timeout" ? "signature_extraction_timeout" :
      answer.code === "unavailable" ? "signature_ai_unavailable" : "signature_extraction_unsuitable");
  }
  let preview: { png: Buffer; hash: string };
  try {
    preview = await extractSignaturePixels(photo, answer.box);
  } catch {
    return finish("failed", "signature_extraction_unsuitable");
  }
  return Date.now() <= deadlineAt ? finish("done", preview) : finish("failed", "signature_extraction_timeout");
});
