// Drafts (design.md 6.5 step 1, 6.6 수정 초안). Every claimant call is tied to an anonymous session and a draft.
import type { CallableRequest } from "firebase-functions/v2/https";
import type { DocumentReference, DocumentSnapshot, Transaction } from "firebase-admin/firestore";
import { z } from "zod";
import { LIMITS } from "../shared/constants";
import { db, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { clientIp, requireAnonymous } from "../lib/session";
import { denied, notFound, precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { randomId, sha256Hex } from "../lib/links";
import type { DraftDoc, DraftKind, DraftRequestDoc, VerifiedDeviceDoc } from "./types";
import { ocrAvailable } from "../ocr/settings";
import { consentRef } from "../ocr/model";
import { requireReportAppCheck } from "../lib/problemReportPolicy";

export const draftRef = (draftId: string) => db.doc(`drafts/${draftId}`) as DocumentReference<DraftDoc>;
export const slotsCol = (draftId: string) => db.collection(`drafts/${draftId}/slots`);
export const emailKeyOf = (email: string) => email.trim().toLowerCase();

export const draftIdSchema = z.string().regex(/^d_[A-Za-z0-9_-]{10,40}$/);

/** 10.3 조회용 초안 `lookup`: preparation deadline (before the code is verified) and the list window after it. */
export const LOOKUP_PREPARE_MS = 45 * 60_000;
export const LOOKUP_VIEW_MS = 30 * 60_000;

/** Positive allow-lists of draft kinds per function (10.3, 1.16). Anything not listed is refused (draft_wrong_kind). */
export const DRAFT_KINDS = {
  emailCode: ["new", "revision", "cancel", "lookup", "report"],
  uploads: ["new", "revision"],
  duplicates: ["new", "revision"],
  prefill: ["new"],
  publicDevice: ["new"],
} as const satisfies Record<string, readonly DraftKind[]>;

export function newDraftDoc(kind: DraftKind, uid: string, claimId: string, extra: Partial<DraftDoc> = {}): DraftDoc {
  const now = Timestamp.now();
  return {
    kind,
    uid,
    claimId,
    baseRound: null,
    status: "open",
    version: 1,
    fixedEmail: null,
    email: null,
    emailKey: null,
    emailVerifiedAt: null,
    emailVerifiedBy: null,
    verifiedDeviceId: null,
    emailCode: null,
    slotCount: 0,
    slotBytes: 0,
    keptFiles: [],
    lock: null,
    rejectCount: 0,
    lastDecision: null,
    submittedAt: null,
    resultRound: null,
    createdAt: now,
    expiresAt: Timestamp.fromMillis(now.toMillis() + LIMITS.draftHours * 3600_000),
    ...extra,
  };
}

/**
 * Validate ownership and expiry of a draft snapshot. Submitted drafts pass (callers decide).
 * A draft being cleaned (6.9.8 step 2) is refused on every path, including the re-call of a submitted draft.
 */
export function checkDraft(snap: DocumentSnapshot<DraftDoc>, uid: string, kinds?: readonly DraftKind[]): DraftDoc {
  const d = snap.data();
  if (!d) notFound("draft_not_found");
  if (d.uid !== uid) denied("draft_not_owned");
  if (d.status === "cleaning") precondition("draft_expired");
  if (d.status === "void") precondition("draft_replaced");
  if (d.status === "open" && d.expiresAt.toMillis() <= Date.now()) precondition("draft_expired");
  if ((kinds && !kinds.includes(d.kind)) || (!kinds && d.kind === "report")) precondition("draft_wrong_kind");
  return d;
}

export async function loadDraft(req: CallableRequest, draftId: string, kinds?: readonly DraftKind[]) {
  const { uid } = requireAnonymous(req);
  const snap = await draftRef(draftId).get();
  return { uid, draft: checkDraft(snap, uid, kinds) };
}

export async function loadDraftInTx(tx: Transaction, uid: string, draftId: string, kinds?: readonly DraftKind[]) {
  const snap = await tx.get(draftRef(draftId));
  return checkDraft(snap, uid, kinds);
}

export const isLocked = (d: DraftDoc) => !!d.lock && d.lock.expiresAt.toMillis() > Date.now();

/**
 * The draft's email is verified. Only "new" drafts accept a remembered device; revision/cancel/lookup always need a code
 * (10.3 수정·취소의 이메일 재확인, 1.16). A device-verified draft must also pass recheckDeviceVerification before
 * anything personal is answered or committed (prefill, submit).
 */
export function requireVerified(d: DraftDoc): { email: string; emailKey: string } {
  if (!d.email || !d.emailKey || !d.emailVerifiedAt || !d.emailVerifiedBy) precondition("email_not_verified");
  if (d.emailVerifiedBy !== "code" && (d.kind !== "new" || d.emailVerifiedBy !== "device")) precondition("email_not_verified");
  if (d.emailVerifiedBy === "device" && (!d.verifiedDeviceId || d.publicDevice)) precondition("device_verification_lost");
  return { email: d.email, emailKey: d.emailKey };
}

export const verifiedDeviceRef = (id: string) => db.doc(`verifiedDevices/${id}`) as DocumentReference<VerifiedDeviceDoc>;

/** A device record can verify `emailKey` now: exists, active (missing status = active), unexpired, same email key. */
export function deviceUsable(dev: VerifiedDeviceDoc | undefined, emailKey: string, nowMs = Date.now()): dev is VerifiedDeviceDoc {
  return !!dev && (dev.status ?? "active") === "active" && dev.emailKey === emailKey && dev.expiresAt.toMillis() > nowMs;
}

/**
 * 10.3 확인 근거 재검사 (28차 F2): a draft verified by a remembered device is still backed by that record right now.
 * Code-verified drafts pass without a read. Throws device_verification_lost otherwise.
 */
export async function recheckDeviceVerification(d: DraftDoc, tx?: Transaction): Promise<void> {
  if (await deviceVerificationLost(d, tx)) precondition("device_verification_lost");
}

/** Same check, as a boolean (for transactions that return an outcome instead of throwing). */
export async function deviceVerificationLost(d: DraftDoc, tx?: Transaction): Promise<boolean> {
  if (d.emailVerifiedBy !== "device") return false;
  if (!d.verifiedDeviceId || !d.emailKey || d.kind !== "new" || d.publicDevice) return true;
  const ref = verifiedDeviceRef(d.verifiedDeviceId);
  const dev = (tx ? await tx.get(ref) : await ref.get()).data();
  return !deviceUsable(dev, d.emailKey);
}

export const prepareRequestIdSchema = z.string().regex(/^p_[A-Za-z0-9_-]{10,40}$/);
/** The kind is part of the key, so a lookup request never maps to (or replaces) a "new" draft. "new" keeps the 1.15 key. */
export const draftRequestRef = (uid: string, prepareRequestId: string, kind: "new" | "lookup" | "report" = "new") =>
  db.doc(
    `draftRequests/${sha256Hex(kind === "new" ? `${uid}:${prepareRequestId}` : `${uid}:${kind}:${prepareRequestId}`).slice(0, 48)}`,
  ) as DocumentReference<DraftRequestDoc>;

/** A draft the same request may be handed again: same owner and kind, still open and unexpired. */
const reusable = (d: DraftDoc | undefined, uid: string, kind: DraftKind, nowMs: number) =>
  !!d && d.uid === uid && d.kind === kind && d.status === "open" && d.expiresAt.toMillis() > nowMs;

function freshDraft(kind: "new" | "lookup" | "report", uid: string) {
  const draftId = `d_${randomId(16)}`;
  if (kind === "new") return { draftId, doc: newDraftDoc("new", uid, `c_${randomId(15)}`) };
  const doc = newDraftDoc(kind, uid, "");
  doc.expiresAt = Timestamp.fromMillis(doc.createdAt.toMillis() + LOOKUP_PREPARE_MS);
  return { draftId, doc };
}

/** Open lookup drafts of this anonymous session (at most one is kept open: a new one closes the others). */
const openLookups = (uid: string) =>
  db.collection("drafts").where("uid", "==", uid).where("kind", "==", "lookup").where("status", "==", "open");

// createDraft: 작성 화면을 열면 서버가 초안을 만든다 (48시간). The claim id is allocated now so storage paths are stable.
// 8.1 첫 화면: the screen sends the prepare-request id it made when it opened. The request doc and the draft are
// created in one transaction, so a retry (or two concurrent calls) with the same anonymous UID + request id returns
// the same draft instead of creating a second one.
// 10.3 (1.16): kind "lookup" makes a my-claims lookup draft (45-minute preparation deadline, no claim id, no uploads).
export const createDraftDef = defineCallable(
  {
    schema: z
      .object({ prepareRequestId: prepareRequestIdSchema.optional(), kind: z.enum(["new", "lookup", "report"]).optional() })
      .passthrough(),
  },
  async ({ prepareRequestId, kind: kindIn }, req) => {
    const kind = kindIn ?? "new";
    if (kind === "report") requireReportAppCheck(req);
    const { uid } = requireAnonymous(req);
    await hitLimits([
      { key: `createDraft:uid:${uid}`, max: 30, windowSeconds: 3600 },
      { key: `createDraft:ip:${clientIp(req)}`, max: 200, windowSeconds: 3600 },
    ]);
    // 6.9.1 기능 표시: the same ocrAvailable on new, resumed (reused) and revision drafts. ocrConsentGen is the draft's
    // current consent gen (0 for a fresh draft) so the screen's first "on" carries the right expectedGen.
    // Lookup drafts never use auto-read.
    const ocr = kind === "new" ? await ocrAvailable() : false;
    const answer = (draftId: string, d: DraftDoc, reused: boolean, consentGen = 0) => ({
      draftId,
      kind,
      expiresAt: d.expiresAt.toMillis(),
      reused,
      ocrAvailable: ocr,
      ocrConsentGen: consentGen,
    });
    if (!prepareRequestId && kind === "new") {
      const { draftId, doc } = freshDraft("new", uid);
      await draftRef(draftId).create(doc);
      return answer(draftId, doc, false);
    }
    const reqRef = prepareRequestId ? draftRequestRef(uid, prepareRequestId, kind) : null;
    return db.runTransaction(async (tx) => {
      const nowMs = Date.now();
      const prior = reqRef ? (await tx.get(reqRef)).data() : undefined;
      if (prior && prior.uid === uid) {
        const d = (await tx.get(draftRef(prior.draftId))).data();
        if (reusable(d, uid, kind, nowMs)) {
          // The screen opens with auto-read off but must know the server's consent gen, or its first [켜기] is refused.
          const consentGen = kind === "new" ? (await tx.get(consentRef(prior.draftId))).data()?.consentGen ?? 0 : 0;
          return answer(prior.draftId, d!, true, consentGen);
        }
      }
      // One open lookup draft per anonymous session: close the others (state re-read in this transaction).
      const others = kind === "lookup" ? await tx.get(openLookups(uid)) : null;
      // No draft for this request yet (or it expired / was submitted): make one and point the request at it.
      const { draftId, doc } = freshDraft(kind, uid);
      for (const o of others?.docs ?? []) {
        const od = o.data() as DraftDoc;
        if (od.uid === uid && od.kind === "lookup" && od.status === "open") tx.update(o.ref, { status: "void", lock: null });
      }
      tx.create(draftRef(draftId), doc);
      if (reqRef) {
        const r: DraftRequestDoc = { uid, kind, draftId, createdAt: doc.createdAt, expiresAt: doc.expiresAt };
        tx.set(reqRef, r);
      }
      return answer(draftId, doc, false);
    });
  },
);
