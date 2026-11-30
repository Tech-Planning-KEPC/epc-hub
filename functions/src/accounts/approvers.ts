// Who approves registration and password reset requests (9.5 표): dept accounts -> the committee chair
// (admins if the chair is not active or after 3 days), other accounts -> admins.
import type { Transaction } from "firebase-admin/firestore";
import type { MailRecipient } from "../shared/types";
import type { StaffSession } from "../lib/session";
import { db } from "../lib/firebase";
import { denied } from "../lib/errors";
import { ADMINS_RECIPIENT, accountRecipient, committeeOfScope, getUserTx, type RegistrationRequestDoc, type UserDoc } from "./model";

export const ESCALATE_AFTER_MS = 3 * 86400_000;

export interface ApproverInfo {
  approverType: "chair" | "admin";
  approverAccountId: string | null;
  committeeCode: string | null;
  recipient: MailRecipient;
}

/** Chair account id of a committee: committees/{code}.chairId, else none. */
async function chairIdTx(tx: Transaction, committeeCode: string): Promise<string | null> {
  const c = await tx.get(db.doc(`committees/${committeeCode}`));
  return (c.get("chairId") as string | null | undefined) ?? null;
}

/** READS: committee + chair account for dept accounts. */
export async function resolveApproverTx(tx: Transaction, target: Pick<UserDoc, "accountType" | "scopeCode">): Promise<ApproverInfo> {
  const committeeCode = target.accountType === "dept" ? committeeOfScope(target.scopeCode) : null;
  if (committeeCode) {
    const chairId = await chairIdTx(tx, committeeCode);
    const chair = chairId ? await getUserTx(tx, chairId) : null;
    if (chair && chair.status === "active") {
      return { approverType: "chair", approverAccountId: chair.accountId, committeeCode, recipient: accountRecipient(chair) };
    }
    return { approverType: "admin", approverAccountId: chairId, committeeCode, recipient: ADMINS_RECIPIENT };
  }
  return { approverType: "admin", approverAccountId: null, committeeCode: null, recipient: ADMINS_RECIPIENT };
}

/**
 * May this staff session decide the request? READS the chair account when an admin wants to take over a chair's
 * request (allowed when escalated, older than 3 days, or the chair is no longer active).
 */
export async function assertCanDecideTx(tx: Transaction, s: StaffSession, r: RegistrationRequestDoc): Promise<void> {
  if (s.accountType === "chair") {
    if (r.approverType === "chair" && r.approverAccountId === s.accountId && r.committeeCode === s.scopeCode) return;
    denied("not_your_request");
  }
  if (s.accountType !== "admin") denied("wrong_account_type");
  if (r.approverType === "admin") return;
  if (r.escalatedAt) return;
  if (Date.now() - r.createdAt.toMillis() >= ESCALATE_AFTER_MS) return;
  const chair = r.approverAccountId ? await getUserTx(tx, r.approverAccountId) : null;
  if (!chair || chair.status !== "active") return;
  denied("chair_decides_first");
}

/** Same rule, no transaction (list screens). */
export function canDecideSync(s: StaffSession, r: RegistrationRequestDoc, chairActive: boolean): boolean {
  if (s.accountType === "chair") return r.approverType === "chair" && r.approverAccountId === s.accountId && r.committeeCode === s.scopeCode;
  if (s.accountType !== "admin") return false;
  if (r.approverType === "admin" || r.escalatedAt) return true;
  if (Date.now() - r.createdAt.toMillis() >= ESCALATE_AFTER_MS) return true;
  return !chairActive;
}
