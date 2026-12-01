// startClaimRevision / startClaimCancel / getClaimForEdit (design.md 6.6 청구자가 하는 일, 수정 초안).
// A revision draft is bound to the claim, the rejected round, and the anonymous session. Only one is open per claim:
// starting a new one voids the previous (claim.revisionDraftId points at the current one).
import { z } from "zod";
import type { Claim, ClaimContact, ClaimFile, ItemCode } from "../shared/types";
import { canRevise, nextSubmissionIsLast } from "../shared/claimRules";
import { db } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { clientIp, requireAnonymous } from "../lib/session";
import { precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { randomId } from "../lib/links";
import { draftIdSchema, draftRef, loadDraft, newDraftDoc, requireVerified } from "./drafts";
import { loadClaimByToken } from "./tokens";
import { publicEntries } from "./view";
import { remainingBudget } from "./slots";
import type { DraftDoc } from "./types";
import { ocrAvailable } from "../ocr/settings";
import { consentRef } from "../ocr/model";

export function maskEmail(email: string): string {
  const [user, domain] = email.split("@");
  if (!domain) return "***";
  return `${user.slice(0, Math.min(2, user.length))}${"*".repeat(Math.max(1, user.length - 2))}@${domain}`;
}

const tokenSchema = z.object({ token: z.string().min(10).max(4096) });

async function limitStarts(req: Parameters<typeof requireAnonymous>[0], uid: string) {
  await hitLimits([
    { key: `claimAction:uid:${uid}`, max: 20, windowSeconds: 3600 },
    { key: `claimAction:ip:${clientIp(req)}`, max: 60, windowSeconds: 3600 },
  ]);
}

export const startClaimRevisionDef = defineCallable({ schema: tokenSchema }, async ({ token }, req) => {
  const { uid } = requireAnonymous(req);
  await limitStarts(req, uid);
  const draftId = `d_${randomId(16)}`;
  const ocr = await ocrAvailable();
  return db.runTransaction(async (tx) => {
    const { claimId, claim } = await loadClaimByToken(token, "edit", tx);
    if (claim.status !== "rejected") precondition("claim_not_rejected");
    if (!canRevise(claim.round)) precondition("revision_limit_reached");
    const ids = [...new Set(claim.entries.flatMap((e) => e.fileIds))];
    const fileSnaps = ids.length ? await tx.getAll(...ids.map((id) => db.doc(`claims/${claimId}/files/${id}`))) : [];
    const prevId = claim.revisionDraftId;
    const prev = prevId ? (await tx.get(draftRef(prevId))).data() : undefined;

    if (prevId && prev && prev.status === "open") tx.update(draftRef(prevId), { status: "void", lock: null });
    const doc: DraftDoc = newDraftDoc("revision", uid, claimId, {
      baseRound: claim.round,
      fixedEmail: claim.claimant.email,
      keptFiles: fileSnaps.map((s) => ({ fileId: s.id, sizeBytes: Number((s.data() as ClaimFile | undefined)?.sizeBytes ?? 0) })),
    });
    tx.create(draftRef(draftId), doc);
    tx.update(db.doc(`claims/${claimId}`), { revisionDraftId: draftId });
    return {
      draftId,
      maskedEmail: maskEmail(claim.claimant.email),
      claimNo: claim.claimNo,
      round: claim.round,
      lastChance: nextSubmissionIsLast(claim.round),
      expiresAt: doc.expiresAt.toMillis(),
      ocrAvailable: ocr,
      ocrConsentGen: 0, // a fresh draft: no consent record yet
    };
  });
});

// Cancel also re-checks the email first (6.6 취소와 방치: 이메일 재확인 후, 사유는 선택).
export const startClaimCancelDef = defineCallable({ schema: tokenSchema }, async ({ token }, req) => {
  const { uid } = requireAnonymous(req);
  await limitStarts(req, uid);
  const { claimId, claim } = await loadClaimByToken(token, "cancel");
  if (claim.status !== "rejected") precondition("claim_not_rejected");
  const draftId = `d_${randomId(16)}`;
  const doc = newDraftDoc("cancel", uid, claimId, { baseRound: claim.round, fixedEmail: claim.claimant.email });
  await draftRef(draftId).create(doc);
  return {
    draftId,
    maskedEmail: maskEmail(claim.claimant.email),
    claimNo: claim.claimNo,
    round: claim.round,
    totalCents: claim.totalCents,
    departmentName: claim.departmentName,
  };
});

/** The revision draft must still be the claim's current one and the claim still rejected at the base round. */
export function assertRevisionCurrent(claim: Claim | undefined, d: DraftDoc, draftId: string): asserts claim is Claim {
  if (!claim) precondition("claim_not_found");
  if (claim.status !== "rejected" || claim.round !== d.baseRound) precondition("revision_stale");
  if (claim.revisionDraftId !== draftId) precondition("revision_replaced");
}

export const getClaimForEditDef = defineCallable({ schema: z.object({ draftId: draftIdSchema }) }, async ({ draftId }, req) => {
  const { draft } = await loadDraft(req, draftId, ["revision"]);
  requireVerified(draft);
  if (draft.status !== "open") precondition("draft_submitted");
  const claimId = draft.claimId;
  const [claimSnap, contactSnap, consentSnap] = await Promise.all([
    db.doc(`claims/${claimId}`).get(),
    db.doc(`claims/${claimId}/private/contact`).get(),
    consentRef(draftId).get(),
  ]);
  const claim = claimSnap.data() as Claim | undefined;
  assertRevisionCurrent(claim, draft, draftId);
  const contact = contactSnap.data() as ClaimContact | undefined;
  const ids = [...new Set(claim.entries.flatMap((e) => e.fileIds))];
  const fileSnaps = ids.length ? await db.getAll(...ids.map((id) => db.doc(`claims/${claimId}/files/${id}`))) : [];
  const files = new Map(fileSnaps.filter((s) => s.exists).map((s) => [s.id, s.data() as ClaimFile]));
  // 6.6 step 6: flag item codes that were deactivated or made non-claimable since.
  const codes = [...new Set(claim.entries.flatMap((e) => e.allocations.map((a) => a.itemCode)))];
  const itemSnaps = codes.length ? await db.getAll(...codes.map((c) => db.doc(`itemCodes/${c}`))) : [];
  const unavailableItemCodes = itemSnaps
    .filter((s) => {
      const it = s.data() as ItemCode | undefined;
      return !it || it.active !== true || it.claimable !== true || it.departmentCode !== claim.departmentCode;
    })
    .map((s) => s.id);
  return {
    claimId,
    claimNo: claim.claimNo,
    round: claim.round,
    lastChance: nextSubmissionIsLast(claim.round),
    rejection: claim.rejection ? { stage: claim.rejection.stage, reason: claim.rejection.reason, at: claim.rejection.at.toMillis() } : null,
    committeeCode: claim.committeeCode,
    departmentCode: claim.departmentCode,
    entries: publicEntries(claim, files),
    unavailableItemCodes,
    claimant: { ...claim.claimant, phone: contact?.claimantPhone ?? "", address: contact?.claimantAddress ?? null },
    payee: claim.payee ? { nameEn: claim.payee.nameEn, address: contact?.payeeAddress ?? null } : null,
    keptFileIds: draft.keptFiles.map((f) => f.fileId),
    remaining: remainingBudget(draft),
    verifiedBy: draft.emailVerifiedBy,
    ocrAvailable: await ocrAvailable(),
    // 6.9.1: the draft's current consent gen, so a remounted form (screen off) sends the right expectedGen.
    ocrConsentGen: consentSnap.data()?.consentGen ?? 0,
  };
});
