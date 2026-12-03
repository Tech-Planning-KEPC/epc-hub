// "처리할 수 있는 사람" (design 9.14.10 C): the ONE criterion for who can act on claims right now.
//
// An account is processable when ALL hold:
//   1. users/{accountId}.status === "active" and it has a linked login (authUid);
//   2. authAccounts/{authUid} exists, status "active", and points back at the account (accountId);
//   3. that login is not gated by an admin-set password: mustChange is not set, and it is not past mustChangeUntil
//      (lib/session.ts loginGate; with PASSWORD_FORCE_CHANGE=off in a listed dev project this never blocks).
//
// Use it (and nothing looser) for: redirect targets, reassignment targets, approval mail recipients, the finance
// head count, and "last finance account" decisions. Callers are rewired by the feature work; this file only defines it.
import type { Transaction } from "firebase-admin/firestore";
import type { AuthAccount, UserAccount } from "../shared/types";
import { loginGate } from "../lib/session";
import { authAccountRef, userRef } from "./model";

export type NotProcessableReason = "account_missing" | "account_not_active" | "no_login" | "login_not_active" | "login_mismatch" | "password_change_required" | "password_change_expired";

export interface ProcessableCheck<U extends UserAccount = UserAccount> {
  processable: boolean;
  reason: NotProcessableReason | null;
  user: U | null;
  login: AuthAccount | null;
}

/** Pure check on docs you already read (same snapshot). */
export function processableReason(
  u: Pick<UserAccount, "accountId" | "status" | "authUid"> | null | undefined,
  a: Pick<AuthAccount, "accountId" | "status" | "mustChange" | "mustChangeUntil"> | null | undefined,
  nowMs = Date.now(),
): NotProcessableReason | null {
  if (!u) return "account_missing";
  if (u.status !== "active") return "account_not_active";
  if (!u.authUid) return "no_login";
  if (!a || a.status !== "active") return "login_not_active";
  if (a.accountId !== u.accountId) return "login_mismatch";
  const g = loginGate(a, nowMs);
  if (g === "must_change") return "password_change_required";
  if (g === "expired") return "password_change_expired";
  return null;
}

export const isProcessable = (u: Parameters<typeof processableReason>[0], a: Parameters<typeof processableReason>[1], nowMs = Date.now()) =>
  processableReason(u, a, nowMs) === null;

/**
 * Transaction read: users/{accountId} then authAccounts/{authUid}. Reads only (call before any write). Returns the docs
 * so callers do not read them again.
 */
export async function readProcessableTx<U extends UserAccount = UserAccount>(tx: Transaction, accountId: string): Promise<ProcessableCheck<U>> {
  const u = ((await tx.get(userRef(accountId))).data() as U | undefined) ?? null;
  const a = u?.authUid ? (((await tx.get(authAccountRef(u.authUid))).data() as AuthAccount | undefined) ?? null) : null;
  const reason = processableReason(u, a);
  return { processable: reason === null, reason, user: u, login: a };
}

/** Transaction variant returning only the verdict. */
export async function isProcessableAccountTx(tx: Transaction, accountId: string): Promise<boolean> {
  return (await readProcessableTx(tx, accountId)).processable;
}

/** Outside a transaction (mail recipient lists, screens). */
export async function readProcessable<U extends UserAccount = UserAccount>(accountId: string): Promise<ProcessableCheck<U>> {
  const u = ((await userRef(accountId).get()).data() as U | undefined) ?? null;
  const a = u?.authUid ? (((await authAccountRef(u.authUid).get()).data() as AuthAccount | undefined) ?? null) : null;
  const reason = processableReason(u, a);
  return { processable: reason === null, reason, user: u, login: a };
}

export async function isProcessableAccount(accountId: string): Promise<boolean> {
  return (await readProcessable(accountId)).processable;
}
