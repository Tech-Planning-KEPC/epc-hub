// Read functions for approver screens (design.md 10.1.6, 10.2, 5.8, 6.6 결재자 화면, 11).
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { LIMITS } from "../shared/constants";
import type { ClaimContact, ClaimEvent, ClaimFile, Department, ReceiptEntry } from "../shared/types";
import { bucket, db } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { requireStaff } from "../lib/session";
import { denied, notFound } from "../lib/errors";
import { claimRef, millis, recheckStaffNow, viewableRounds, type ClaimDoc, type RoundView } from "./common";

const claimIdSchema = z.string().min(1).max(128);

async function loadClaim(claimId: string): Promise<ClaimDoc> {
  const snap = await claimRef(claimId).get();
  if (!snap.exists) notFound("claim_not_found");
  return snap.data() as ClaimDoc;
}

// ---------- listClaimEvents ----------

export const listClaimEventsDef = defineCallable({ schema: z.object({ claimId: claimIdSchema }) }, async (data, req) => {
  const s = await requireStaff(req);
  const claim = await loadClaim(data.claimId);
  const rounds = await viewableRounds(s, data.claimId, claim);
  if (rounds.size === 0) denied("not_viewer");
  const snap = await db.collection(`claims/${data.claimId}/events`).get();
  const events = snap.docs
    .map((d) => ({ id: d.id, ...(d.data() as ClaimEvent & { details?: Record<string, unknown> }) }))
    .filter((e) => rounds.has(e.round))
    .map((e) => ({
      id: e.id,
      type: e.type,
      round: e.round,
      stage: e.stage ?? null,
      actor:
        typeof e.actor === "string"
          ? e.actor
          : { accountId: e.actor.accountId, holderRound: e.actor.holderRound, holderName: e.actor.holderName ?? null },
      reason: e.reason ?? null,
      fromStatus: e.fromStatus ?? null,
      toStatus: e.toStatus ?? null,
      details: pickDetails(e.details),
      at: millis(e.at),
    }))
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return { events, rounds: [...rounds.keys()].sort((a, b) => a - b) };
});

/** Only non-sensitive detail keys are returned to approvers. */
function pickDetails(d: Record<string, unknown> | undefined) {
  if (!d) return null;
  const out: Record<string, unknown> = {};
  for (const k of ["kind", "from", "to", "adminQueue", "fromAdminQueue", "redirectVersion", "restoreNo"]) if (k in d) out[k] = d[k];
  return Object.keys(out).length ? out : null;
}

// ---------- getReceiptUrl ----------

export const getReceiptUrlDef = defineCallable(
  { schema: z.object({ claimId: claimIdSchema, round: z.number().int().min(1).max(LIMITS.maxRounds), fileId: z.string().min(1).max(128) }) },
  async (data, req) => {
    const s = await requireStaff(req);
    const claim = await loadClaim(data.claimId);
    const rounds = await viewableRounds(s, data.claimId, claim);
    const round = rounds.get(data.round);
    // ① the caller may view that round ② the file is in that round's entries (10.1.6).
    if (!round) denied("not_viewer");
    const entry = round.entries.find((e) => (e.fileIds ?? []).includes(data.fileId));
    if (!entry) denied("file_not_in_round");
    const fSnap = await db.doc(`claims/${data.claimId}/files/${data.fileId}`).get();
    const file = fSnap.data() as ClaimFile | undefined;
    if (!file?.path) notFound("file_not_found");
    // Sensitive read: re-check the login link right before issuing (9.12).
    await recheckStaffNow(s);
    const url = await signedReadUrl(file.path, LIMITS.receiptUrlSeconds);
    return {
      url,
      contentType: file.contentType,
      fileName: file.fileName,
      pages: file.pages ?? 1,
      receiptId: entry.receiptId,
      expiresAt: Date.now() + LIMITS.receiptUrlSeconds * 1000,
    };
  },
);

/**
 * 5-minute V4 signed URL in production. The Storage emulator cannot sign, so there we return a download-token
 * URL (the token bypasses rules in the emulator only; production never gets download tokens from here).
 */
export async function signedReadUrl(path: string, seconds: number): Promise<string> {
  const f = bucket().file(path);
  const emu = process.env.FIREBASE_STORAGE_EMULATOR_HOST || process.env.STORAGE_EMULATOR_HOST;
  if (emu) {
    const [meta] = await f.getMetadata();
    let token = (meta.metadata?.firebaseStorageDownloadTokens as string | undefined)?.split(",")[0];
    if (!token) {
      token = randomUUID();
      await f.setMetadata({ metadata: { firebaseStorageDownloadTokens: token } });
    }
    const host = emu.replace(/^https?:\/\//, "");
    return `http://${host}/v0/b/${bucket().name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
  }
  const [url] = await f.getSignedUrl({ version: "v4", action: "read", expires: Date.now() + seconds * 1000 });
  return url;
}

// ---------- getClaimRoundDiff ----------

type FieldName = "receiptDate" | "merchant" | "receiptAmountCents" | "allocations" | "claimedCents" | "partialReason" | "files" | "duplicateException";

function entryChanges(a: ReceiptEntry, b: ReceiptEntry): FieldName[] {
  const out: FieldName[] = [];
  if (a.receiptDate !== b.receiptDate) out.push("receiptDate");
  if ((a.merchant ?? null) !== (b.merchant ?? null) || !!a.noMerchant !== !!b.noMerchant) out.push("merchant");
  if (a.receiptAmountCents !== b.receiptAmountCents) out.push("receiptAmountCents");
  const alloc = (e: ReceiptEntry) => JSON.stringify((e.allocations ?? []).map((x) => [x.itemCode, x.description, x.amountCents]));
  if (alloc(a) !== alloc(b)) out.push("allocations");
  if (a.claimedCents !== b.claimedCents) out.push("claimedCents");
  if ((a.partialReason ?? null) !== (b.partialReason ?? null)) out.push("partialReason");
  if (JSON.stringify(a.fileIds ?? []) !== JSON.stringify(b.fileIds ?? [])) out.push("files");
  if ((a.duplicateException?.reason ?? null) !== (b.duplicateException?.reason ?? null)) out.push("duplicateException");
  return out;
}

export function diffRounds(from: RoundView, to: RoundView) {
  const before = new Map(from.entries.map((e) => [e.receiptId, e]));
  const after = new Map(to.entries.map((e) => [e.receiptId, e]));
  const receipts: { receiptId: string; change: "added" | "removed" | "changed" | "same"; fields: FieldName[]; before: ReceiptEntry | null; after: ReceiptEntry | null }[] = [];
  for (const e of to.entries) {
    const b = before.get(e.receiptId);
    if (!b) receipts.push({ receiptId: e.receiptId, change: "added", fields: [], before: null, after: e });
    else {
      const fields = entryChanges(b, e);
      receipts.push({ receiptId: e.receiptId, change: fields.length ? "changed" : "same", fields, before: b, after: e });
    }
  }
  for (const e of from.entries) {
    if (!after.has(e.receiptId)) receipts.push({ receiptId: e.receiptId, change: "removed", fields: [], before: e, after: null });
  }
  return {
    departmentChanged: from.departmentCode !== to.departmentCode,
    fromDepartmentCode: from.departmentCode,
    toDepartmentCode: to.departmentCode,
    totalFrom: from.totalCents,
    totalTo: to.totalCents,
    receipts,
  };
}

export const getClaimRoundDiffDef = defineCallable(
  {
    schema: z.object({
      claimId: claimIdSchema,
      fromRound: z.number().int().min(1).max(LIMITS.maxRounds).optional(),
      toRound: z.number().int().min(1).max(LIMITS.maxRounds).optional(),
    }),
  },
  async (data, req) => {
    const s = await requireStaff(req);
    const claim = await loadClaim(data.claimId);
    const rounds = await viewableRounds(s, data.claimId, claim);
    if (rounds.size === 0) denied("not_viewer");
    const toRound = data.toRound ?? claim.round;
    const fromRound = data.fromRound ?? toRound - 1;
    const to = rounds.get(toRound);
    const from = rounds.get(fromRound);
    // Rounds the caller may not view are never returned (6.6).
    if (!to || !from || fromRound >= toRound) return { available: false as const, fromRound, toRound };
    const diff = diffRounds(from, to);
    let deptNames: Record<string, string> = {};
    if (diff.departmentChanged) {
      const snaps = await db.getAll(db.doc(`departments/${from.departmentCode}`), db.doc(`departments/${to.departmentCode}`));
      deptNames = Object.fromEntries(snaps.filter((x) => x.exists).map((x) => [x.id, (x.data() as Department).name]));
    }
    return {
      available: true as const,
      fromRound,
      toRound,
      ...diff,
      departmentNames: deptNames,
      previousRejection: from.rejection
        ? { stage: from.rejection.stage, reason: from.rejection.reason, holderName: from.rejection.holderName ?? null, at: millis(from.rejection.at) }
        : null,
    };
  },
);

// ---------- getClaimContact ----------

export const getClaimContactDef = defineCallable({ schema: z.object({ claimId: claimIdSchema }) }, async (data, req) => {
  const s = await requireStaff(req, { types: ["finance", "admin"] });
  const snap = await db.doc(`claims/${data.claimId}/private/contact`).get();
  if (!snap.exists) notFound("contact_not_found");
  await recheckStaffNow(s);
  const c = snap.data() as ClaimContact & Record<string, unknown>;
  return {
    claimantPhone: c.claimantPhone ?? null,
    claimantAddress: c.claimantAddress ?? null,
    payeeAddress: c.payeeAddress ?? null,
    effectiveAddress: c.effectiveAddress ?? null,
  };
});
