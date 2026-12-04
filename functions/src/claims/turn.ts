import type { Transaction } from "firebase-admin/firestore";
import { STAGE_STATUS, type Stage } from "../shared/constants";
import type { Department } from "../shared/types";
import type { StaffSession } from "../lib/session";
import { denied, precondition } from "../lib/errors";
import { db } from "../lib/firebase";
import { redirectInEffect } from "./redirect";
import type { ClaimDoc } from "./common";

/** Common stage checks inside the transaction (6 규칙): status matches stage, caller is the assignee. */
export function checkTurn(claim: ClaimDoc, s: StaffSession, exp: { stage: Stage; round: number }): Stage {
  const a = claim.assignee;
  if (!a || STAGE_STATUS[a.stage] !== claim.status) precondition("not_pending", "결재할 차례인 청구가 아닙니다.");
  if (exp.stage !== a.stage) precondition("claim_changed", "청구 상태가 바뀌었습니다.");
  if (exp.round !== claim.round) precondition("claim_changed", "청구 상태가 바뀌었습니다.");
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
