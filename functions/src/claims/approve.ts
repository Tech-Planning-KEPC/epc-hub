// approveClaim / rejectClaim (design.md 6 table, 6.1, 6.7, 7.1, 9.12).
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { STAGE_STATUS, type ClaimStatus, type Stage } from "../shared/constants";
import type { Actor, ApprovalRecord, Committee, Department, MailRecipient, UserAccount } from "../shared/types";
import { isValidReason } from "../shared/claimRules";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { actorOf, recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { denied, invalid, precondition } from "../lib/errors";
import { enqueueMail } from "../lib/mailEvents";
import { checkFinanceApprovable } from "../duplicates/reserve";
import { readProcessableTx } from "../accounts/processable";
import { redirectInEffect } from "./redirect";
import {
  accountRecipient,
  claimRef,
  duplicateReviewRef,
  financeRoleRef,
  getClaimTx,
  incOpen,
  newAssignee,
  stamp,
  union,
  userRef,
  writeEvent,
  type ClaimDoc,
} from "./common";

const turnFields = {
  claimId: z.string().min(1).max(128),
  /** The stage/round the caller was looking at. If the claim moved on, the action is refused (stale screen). */
  stage: z.enum(["dept", "chair", "finance"]).optional(),
  round: z.number().int().min(1).optional(),
};

/** Common stage checks inside the transaction (6 규칙): status matches stage, caller is the assignee. */
function checkTurn(claim: ClaimDoc, s: StaffSession, exp: { stage?: Stage; round?: number }): Stage {
  const a = claim.assignee;
  if (!a || STAGE_STATUS[a.stage] !== claim.status) precondition("not_pending", "결재할 차례인 청구가 아닙니다.");
  if (exp.stage && exp.stage !== a.stage) precondition("claim_changed", "청구 상태가 바뀌었습니다.");
  if (exp.round && exp.round !== claim.round) precondition("claim_changed", "청구 상태가 바뀌었습니다.");
  if (a.role === "admin_queue") denied("admin_queue", "관리자 재지정을 기다리는 청구입니다.");
  if (a.stage === "finance") {
    if (s.accountType !== "finance") denied("not_assignee");
  } else if (a.accountId !== s.accountId) {
    denied("not_assignee");
  }
  return a.stage;
}

/**
 * 9.14.10 F: while the department's redirect is in effect, claims left on the ORIGINAL leader account (moveExisting
 * off, or not moved yet) are "처리 대기 (위임 중)": the original holder may not approve or reject them. Checked in the
 * commit transaction (reads the department, so a release that commits first is seen). An admin reassignment lifts it.
 */
export async function assertNotDelegatedAway(tx: Transaction, claim: ClaimDoc, s: StaffSession): Promise<void> {
  const a = claim.assignee;
  if (!a || a.stage !== "dept" || a.via === "reassign" || a.accountId !== s.accountId) return;
  const dept = (await tx.get(db.doc(`departments/${claim.departmentCode}`))).data() as Department | undefined;
  if (dept?.leaderId === s.accountId && redirectInEffect(dept.redirect) && dept.redirect.toId !== s.accountId) {
    denied("delegated_away", "리다이렉트 중이라 이 부서 청구는 대신 맡은 부장이 처리합니다.");
  }
}

// ---------------------------------------------------------------------------------------------------------

export const approveClaimDef = defineCallable({ schema: z.object(turnFields) }, async (data, req) => {
  const s = await requireStaff(req, { types: ["dept", "chair", "finance"] });
  return db.runTransaction(async (tx) => {
    const claim = await getClaimTx(tx, data.claimId);
    const me = await recheckStaffInTx(tx, s);
    const stage = checkTurn(claim, s, data);
    await assertNotDelegatedAway(tx, claim, s);
    // Same account never approves two stages (6.7, Q25).
    const prior = [claim.approvals?.dept, claim.approvals?.chair].filter(Boolean).map((x) => x!.accountId);
    if (stage !== "dept" && prior.includes(s.accountId)) denied("same_account_twice");

    const actor = actorOf(s, me);
    // Extra context on the approval record for screens and print (12.1): position label, and for redirects
    // "OO부 대신 승인" (6.3).
    const record: ApprovalRecord = {
      ...stamp(actor),
      label: me.label,
      via: claim.assignee!.via,
      onBehalfOfDeptName: claim.assignee!.via === "redirect" ? claim.departmentName : null,
    };
    if (stage === "dept") return approveDept(tx, data.claimId, claim, s, actor, record);
    if (stage === "chair") return approveChair(tx, data.claimId, claim, actor, record);
    return approveFinance(tx, data.claimId, claim, actor, record);
  });
});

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
      details: { adminQueue: true },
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
  writeEvent(tx, claimId, { type: "approved", round: claim.round, stage: "dept", actor, fromStatus: "dept_review", toStatus: "chair_review" });
  return { status: "chair_review" as const, adminQueue: false };
}

async function approveChair(tx: Transaction, claimId: string, claim: ClaimDoc, actor: Actor, record: ApprovalRecord) {
  const roleSnap = await tx.get(financeRoleRef());
  const role = (roleSnap.data() ?? {}) as { activeAccounts?: number; openWork?: number };
  tx.update(claimRef(claimId), {
    status: "finance_review",
    "approvals.chair": record,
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
  writeEvent(tx, claimId, { type: "approved", round: claim.round, stage: "chair", actor, fromStatus: "chair_review", toStatus: "finance_review" });
  return { status: "finance_review" as const, adminQueue: false };
}

async function approveFinance(tx: Transaction, claimId: string, claim: ClaimDoc, actor: Actor, record: ApprovalRecord) {
  const ok = await checkFinanceApprovable(tx, { claimId, claim });
  if (!ok.ok) precondition(ok.reason);
  // finance_review → check_pending stays finance work: openWork unchanged (6.7). No claimant mail (Q5).
  tx.update(claimRef(claimId), {
    status: "check_pending",
    "approvals.finance": record,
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
        currentAssigneeIds: [],
        rejection: { stage, ...actor, reason, at: Timestamp.now() },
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
        ...(kind === "admin_queue" ? { details: { adminQueue: true } } : {}),
      });
    },
  };
}
