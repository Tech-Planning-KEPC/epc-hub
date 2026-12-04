// approveClaim / rejectClaim (design.md 6 table, 6.1, 6.7, 7.1, 9.12).
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { type ClaimStatus, type Stage } from "../shared/constants";
import type { Actor, ApprovalRecord, Committee, MailRecipient, UserAccount } from "../shared/types";
import { isValidReason } from "../shared/claimRules";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { actorOf, recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { denied, invalid, precondition } from "../lib/errors";
import { enqueueMail } from "../lib/mailEvents";
import { checkFinanceApprovable } from "../duplicates/reserve";
import { readProcessableTx } from "../accounts/processable";
import { assertNotDelegatedAway, checkTurn } from "./turn";
import { approvalOperationIdSchema, approvalProofId, assertSignatureRestoreAvailable, lookupApprovalOperation, prepareApprovalProof } from "../signatures/approval";
import { readSignatureMode, requireSignatureAppCheck } from "../signatures/mode";
import {
  accountRecipient,
  claimRef,
  duplicateReviewRef,
  financeRoleRef,
  getClaimTx,
  incOpen,
  newAssignee,
  nextAssignmentVersion,
  stamp,
  union,
  userRef,
  writeEvent,
  type ClaimDoc,
} from "./common";

const turnFields = {
  claimId: z.string().min(1).max(128),
  /** The stage/round the caller was looking at. If the claim moved on, the action is refused (stale screen). */
  stage: z.enum(["dept", "chair", "finance"]),
  round: z.number().int().min(1),
};

// ---------------------------------------------------------------------------------------------------------

export const approveClaimDef = defineCallable({ schema: z.object({ ...turnFields, operationId: approvalOperationIdSchema.optional() }) }, async (data, req) => {
  const session = await requireStaff(req, { types: ["dept", "chair", "finance"] });
  return db.runTransaction(async (tx) => {
    const me = await recheckStaffInTx(tx, session);
    let proof: Awaited<ReturnType<typeof prepareApprovalProof>> | null = null;
    let claim: ClaimDoc;
    if (data.stage === "finance") {
      claim = await getClaimTx(tx, data.claimId);
    } else {
      const target = { claimId: data.claimId, round: data.round, stage: data.stage };
      assertSignatureRestoreAvailable();
      if (data.operationId) requireSignatureAppCheck(req);
      const operation = data.operationId ? await lookupApprovalOperation(tx, data.operationId, target, me) : null;
      if (operation?.status === "completed") return { alreadyApproved: true, approvedAt: operation.approvedAt.toMillis() };
      const settings = await readSignatureMode(tx);
      if (settings.mode !== "legacy") {
        requireSignatureAppCheck(req);
        if (!operation) precondition("signature_prepare_required");
      }
      claim = await getClaimTx(tx, data.claimId);
      if (operation && data.operationId) proof = await prepareApprovalProof(tx, data.operationId, operation, settings, claim, me, session);
    }
    const stage = checkTurn(claim, session, data);
    await assertNotDelegatedAway(tx, claim, session);
    const prior = [claim.approvals?.dept, claim.approvals?.chair].filter(Boolean).map((x) => x!.accountId);
    if (stage !== "dept" && prior.includes(session.accountId)) denied("same_account_twice");

    const actor = actorOf(session, me);
    const record: ApprovalRecord = {
      ...stamp(actor),
      label: me.label,
      via: claim.assignee!.via,
      onBehalfOfDeptName: claim.assignee!.via === "redirect" ? claim.departmentName : null,
      ...(proof ? { signatureEvidence: proof.evidence } : {}),
    };
    const result = stage === "dept" ? await approveDept(tx, data.claimId, claim, session, actor, record)
      : stage === "chair" ? await approveChair(tx, data.claimId, claim, actor, record)
      : await approveFinance(tx, data.claimId, claim, actor, record);
    proof?.commit(record);
    return result;
  });
});

function approvalEventDetails(claim: ClaimDoc, record: ApprovalRecord, stage: "dept" | "chair") {
  const restoreNo = claim.restoreNo ?? 0;
  return { restoreNo, ...(record.signatureEvidence ? { signatureEvidence: record.signatureEvidence, proofId: approvalProofId(claim.round, restoreNo, stage) } : {}) };
}

async function approveDept(tx: Transaction, claimId: string, claim: ClaimDoc, s: StaffSession, actor: Actor, record: ApprovalRecord) {
  const cSnap = await tx.get(db.doc(`committees/${claim.committeeCode}`));
  const committee = cSnap.data() as Committee | undefined;
  const chairId = committee?.chairId ?? null;
  // 9.14.10 C: the approval mail goes only to a chair who can process now; otherwise admins + ops are told.
  const chairCheck = chairId ? await readProcessableTx(tx, chairId) : null;
  const chair = chairCheck?.processable ? (chairCheck.user ?? undefined) : undefined;

  const base = {
    status: "chair_review" as ClaimStatus,
    "approvals.dept": record,
    assignmentVersion: nextAssignmentVersion(claim),
    updatedAt: FieldValue.serverTimestamp(),
  };
  incOpen(tx, s.accountId, -1);

  // Q25: the committee's chair account approved the dept stage (reassigned to it) — the chair stage must be
  // someone else, so it goes to the admin queue. A missing chair account is handled the same way.
  if (!chairId || chairId === s.accountId) {
    tx.update(claimRef(claimId), {
      ...base,
      assignee: newAssignee("chair", null, { role: "admin_queue" }),
      currentAssigneeIds: [],
    });
    enqueueMail(tx, {
      type: "admin_queue_entered",
      claimId,
      to: [{ kind: "admins" }, { kind: "ops" }],
      data: { claimNo: claim.claimNo, committeeName: claim.committeeName },
    });
    writeEvent(tx, claimId, {
      type: "approved",
      round: claim.round,
      stage: "dept",
      actor,
      fromStatus: "dept_review",
      toStatus: "chair_review",
      details: { ...approvalEventDetails(claim, record, "dept"), adminQueue: true },
    });
    return { status: "chair_review" as const, adminQueue: true };
  }

  tx.update(claimRef(claimId), {
    ...base,
    assignee: newAssignee("chair", chairId),
    currentAssigneeIds: [chairId],
    viewerIds: union(claim.viewerIds ?? [], chairId),
  });
  incOpen(tx, chairId, 1);
  if (chair) {
    enqueueMail(tx, {
      type: "approval_request",
      claimId,
      to: [accountRecipient(chair)],
      data: {
        claimNo: claim.claimNo,
        stage: "chair",
        round: claim.round,
        departmentName: claim.departmentName,
        committeeName: claim.committeeName,
        totalCents: claim.totalCents,
        claimantName: claim.claimant?.nameKo ?? "",
        isResubmit: claim.round > 1,
      },
    });
  } else {
    // 7.1: chair account cannot process (not active, no login, forced password change) → admins + ops.
    enqueueMail(tx, {
      type: "chair_unavailable",
      claimId,
      to: [{ kind: "admins" }, { kind: "ops" }],
      data: { claimNo: claim.claimNo, committeeName: claim.committeeName },
    });
  }
  writeEvent(tx, claimId, { type: "approved", round: claim.round, stage: "dept", actor, fromStatus: "dept_review", toStatus: "chair_review", details: approvalEventDetails(claim, record, "dept") });
  return { status: "chair_review" as const, adminQueue: false };
}

async function approveChair(tx: Transaction, claimId: string, claim: ClaimDoc, actor: Actor, record: ApprovalRecord) {
  const roleSnap = await tx.get(financeRoleRef());
  const role = (roleSnap.data() ?? {}) as { activeAccounts?: number; openWork?: number };
  tx.update(claimRef(claimId), {
    status: "finance_review",
    "approvals.chair": record,
    assignmentVersion: nextAssignmentVersion(claim),
    assignee: newAssignee("finance", null, { role: "finance" }),
    currentAssigneeIds: [],
    updatedAt: FieldValue.serverTimestamp(),
  });
  incOpen(tx, actor.accountId, -1);
  tx.set(financeRoleRef(), { openWork: (role.openWork ?? 0) + 1 }, { merge: true });
  const to: MailRecipient[] = (role.activeAccounts ?? 0) > 0 ? [{ kind: "role", role: "finance" }] : [{ kind: "admins" }, { kind: "ops" }];
  enqueueMail(tx, {
    type: "finance_review_request",
    claimId,
    to,
    data: { claimNo: claim.claimNo, departmentName: claim.departmentName, totalCents: claim.totalCents },
  });
  writeEvent(tx, claimId, { type: "approved", round: claim.round, stage: "chair", actor, fromStatus: "chair_review", toStatus: "finance_review", details: approvalEventDetails(claim, record, "chair") });
  return { status: "finance_review" as const, adminQueue: false };
}

async function approveFinance(tx: Transaction, claimId: string, claim: ClaimDoc, actor: Actor, record: ApprovalRecord) {
  const ok = await checkFinanceApprovable(tx, { claimId, claim });
  if (!ok.ok) precondition(ok.reason);
  // finance_review → check_pending stays finance work: openWork unchanged (6.7). No claimant mail (Q5).
  tx.update(claimRef(claimId), {
    status: "check_pending",
    "approvals.finance": record,
    assignmentVersion: nextAssignmentVersion(claim),
    assignee: newAssignee("finance", null, { role: "finance" }),
    currentAssigneeIds: [],
    updatedAt: FieldValue.serverTimestamp(),
  });
  writeEvent(tx, claimId, { type: "approved", round: claim.round, stage: "finance", actor, fromStatus: "finance_review", toStatus: "check_pending" });
  return { status: "check_pending" as const, adminQueue: false };
}

// ---------------------------------------------------------------------------------------------------------

export const rejectClaimDef = defineCallable(
  { schema: z.object({ ...turnFields, reason: z.string().max(400) }) },
  async (data, req) => {
    const reason = data.reason.trim();
    if (!isValidReason(reason)) invalid("reason_too_short", "반려 사유를 5자 이상 적어 주세요.");
    if (reason.length > 200) invalid("reason_too_long");
    const s = await requireStaff(req, { types: ["dept", "chair", "finance"] });
    return db.runTransaction(async (tx) => {
      const claim = await getClaimTx(tx, data.claimId);
      const me = await recheckStaffInTx(tx, s);
      const stage = checkTurn(claim, s, data);
      await assertNotDelegatedAway(tx, claim, s);
      const prep = await prepareRejection(tx, data.claimId, claim, stage);
      const role = stage === "finance" ? (((await tx.get(financeRoleRef())).data() ?? {}) as { openWork?: number }) : null;
      // ---- writes ----
      const actor = actorOf(s, me);
      if (stage === "finance") tx.set(financeRoleRef(), { openWork: Math.max(0, (role?.openWork ?? 0) - 1) }, { merge: true });
      else incOpen(tx, s.accountId, -1);
      prep.commit(tx, actor, reason, "reject");
      return { status: "rejected" as const };
    });
  },
);

/**
 * Shared by rejectClaim and adminRejectQueued: reads cc accounts and the finance duplicate review (reads),
 * then commit() writes the claim, event, mail. Counters are the caller's job (they differ, 6.7).
 * Reservations are kept (the claimant may resubmit); finance [중복 아님 확인] records are bound to the round
 * and become void — we note the discarded round on the review doc when it exists.
 */
export async function prepareRejection(tx: Transaction, claimId: string, claim: ClaimDoc, stage: Stage) {
  // 7.1: chair rejection cc = dept-stage processor; finance rejection cc = dept + chair processors (current holders).
  const ccIds = [
    stage !== "dept" ? claim.approvals?.dept?.accountId : null,
    stage === "finance" ? claim.approvals?.chair?.accountId : null,
  ].filter((x, i, a): x is string => !!x && a.indexOf(x) === i);
  const [ccSnaps, reviewSnap] = await Promise.all([
    Promise.all(ccIds.map((id) => tx.get(userRef(id)))),
    tx.get(duplicateReviewRef(claimId)),
  ]);
  const cc: MailRecipient[] = ccSnaps
    .map((sn) => sn.data() as UserAccount | undefined)
    .filter((u): u is UserAccount => !!u)
    .map(accountRecipient);

  return {
    commit(tx2: Transaction, actor: Actor, reason: string, kind: "reject" | "admin_queue") {
      const fromStatus = claim.status;
      tx2.update(claimRef(claimId), {
        status: "rejected",
        assignee: null,
        assignmentVersion: nextAssignmentVersion(claim),
        currentAssigneeIds: [],
        rejection: { stage, ...actor, reason, at: Timestamp.now(), restoreNo: claim.restoreNo ?? 0,
          chairProofAccess: kind === "reject" && stage === "chair" && claim.assignee?.accountId === actor.accountId },
        updatedAt: FieldValue.serverTimestamp(),
      });
      if (reviewSnap.exists) {
        tx2.update(duplicateReviewRef(claimId), {
          discardedRounds: FieldValue.arrayUnion(claim.round),
          discardedAt: FieldValue.serverTimestamp(),
        });
      }
      enqueueMail(tx2, {
        type: "claim_rejected",
        claimId,
        to: [{ kind: "claimant", email: claim.claimant.email }],
        cc,
        data: {
          claimNo: claim.claimNo,
          round: claim.round,
          stage,
          reason,
          departmentName: claim.departmentName,
          totalCents: claim.totalCents,
        },
      });
      writeEvent(tx2, claimId, {
        type: "rejected",
        round: claim.round,
        stage,
        actor,
        reason,
        fromStatus,
        toStatus: "rejected",
        details: { restoreNo: claim.restoreNo ?? 0, ...(kind === "admin_queue" ? { adminQueue: true } : {}) },
      });
    },
  };
}
