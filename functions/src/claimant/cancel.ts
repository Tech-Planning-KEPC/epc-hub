// cancelClaim (design.md 6.6 취소와 방치, 6.7 "취소" row): eligible claims, cancel token (current round) +
// email re-check (a verified "cancel" draft) + explicit POST. Releases all duplicate reservations, bumps linkVersion.
import { z } from "zod";
import { LIMITS } from "../shared/constants";
import { claimantActions } from "../shared/claimRules";
import { incOpen, nextAssignmentVersion } from "../claims/common";
import { notifyPreviousApprover } from "./changeNotice";
import { db, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { requireAnonymous } from "../lib/session";
import { denied, precondition } from "../lib/errors";
import { enqueueMail } from "../lib/mailEvents";
import { prepareRelease } from "../duplicates/reserve";
import { draftIdSchema, draftRef, loadDraftInTx, requireVerified } from "./drafts";
import { loadClaimByToken, parseClaimToken } from "./tokens";

const schema = z.object({
  token: z.string().min(10).max(4096),
  draftId: draftIdSchema,
  reason: z.string().max(LIMITS.reasonMaxLen * 2).optional().nullable(),
});

export const cancelClaimDef = defineCallable({ schema }, async ({ token, draftId, reason }, req) => {
  const { uid } = requireAnonymous(req);
  const p = parseClaimToken(token, "cancel");
  const why = (reason ?? "").trim().replace(/\s+/g, " ").slice(0, LIMITS.reasonMaxLen) || null;
  return db.runTransaction(async (tx) => {
    const d = await loadDraftInTx(tx, uid, draftId, ["cancel"]);
    if (d.claimId !== p.c) denied("draft_not_for_claim");
    if (d.status === "submitted") return { cancelled: true, claimNo: d.resultClaimNo ?? null, status: "cancelled" };
    const { email } = requireVerified(d);
    const { claimId, claim } = await loadClaimByToken(token, "cancel", tx);
    if (!claimantActions(claim).canCancel) precondition("claim_changed");
    if (email !== claim.claimant.email || d.linkVersion !== claim.linkVersion) denied("link_revoked");
    if (d.baseRound !== claim.round) precondition("link_round_mismatch");
    const release = await prepareRelease(tx, { claimId });

    const now = Timestamp.now();
    release.commit(tx);
    incOpen(tx, claim.assignee?.accountId, -1);
    notifyPreviousApprover(tx, claimId, claim, "cancelled");
    const claimRef = db.doc(`claims/${claimId}`);
    tx.update(claimRef, {
      status: "cancelled",
      cancelled: { by: "claimant", reason: why ?? "", at: now, fromStatus: claim.status },
      linkVersion: claim.linkVersion + 1, // 이전 수정·취소 링크 무효
      assignee: null,
      assignmentVersion: nextAssignmentVersion(claim),
      currentAssigneeIds: [],
      revisionDraftId: null,
      closedAt: now,
      updatedAt: now,
    });
    tx.create(claimRef.collection("events").doc(), {
      type: "cancelled",
      round: claim.round,
      stage: null,
      actor: "claimant",
      reason: why,
      fromStatus: claim.status,
      toStatus: "cancelled",
      at: now,
    });
    enqueueMail(tx, {
      type: "claim_cancelled",
      claimId,
      to: [{ kind: "claimant", email: claim.claimant.email }],
      data: { claimNo: claim.claimNo, by: "claimant", ...(why ? { reason: why } : {}) },
    });
    tx.update(draftRef(draftId), { status: "submitted", submittedAt: now, resultClaimNo: claim.claimNo });
    return { cancelled: true, claimNo: claim.claimNo, status: "cancelled" };
  });
});
