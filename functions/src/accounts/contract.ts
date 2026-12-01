// CONTRACT (owner: accounts module). Used by codes module when a committee/department is created (design 4.2, 9.1),
// by the accounts bulk create path, and by scripts/create-accounts.ts.
import type { Transaction } from "firebase-admin/firestore";
import type { AccountType } from "../shared/constants";
import { LIMITS } from "../shared/constants";
import { FieldValue, Timestamp, db } from "../lib/firebase";
import { writeAudit } from "../lib/audit";
import { precondition } from "../lib/errors";
import { userRef, type UserDoc } from "./model";
import { defaultLoginId, loginIdRef, newLoginFields, readReservationTx, reservationDoc, reservationFreeFor } from "./loginIds";
import { checkRevoke, commitRevoke, readRoleCounters } from "./revoke";

export interface PositionAccountSpec {
  accountId: string; // e.g. "new-life-evangelism", "evangelism-chair"
  accountType: Exclude<AccountType, "admin">;
  scopeCode: string | null;
  label: string; // e.g. "새생명전도부 부장"
}

export interface EnsurePrep {
  exists: boolean;
  /** The default login id is validly reserved by ANOTHER account (commit then refuses with login_id_taken). */
  loginIdConflict: boolean;
  /**
   * Creates users/{accountId} as `unregistered` with initial-login window (9.1, 9.2) and its default login id
   * reservation (loginIds, 9.13) in the same transaction, if missing. No-op if exists.
   */
  commit(tx: Transaction, actor: { accountId: string; authUid: string } | "system"): void;
}

/** New position account document (unregistered, no login, initial-login window open). */
export function newAccountDoc(
  spec: { accountId: string; accountType: AccountType; scopeCode: string | null; label: string },
  initialLoginDays: number,
  createdBy: string,
) {
  return {
    accountId: spec.accountId,
    authUid: null,
    accountType: spec.accountType,
    scopeCode: spec.scopeCode,
    label: spec.label,
    status: "unregistered",
    registrationRequestNo: 0,
    credentialControl: { epoch: 0, opId: null },
    holderRound: 1,
    holderName: null,
    holderPhone: null,
    openAssignments: 0,
    initialLoginUntil: Timestamp.fromMillis(Date.now() + initialLoginDays * 86400_000),
    initialLoginFailures: 0,
    resettingFor: null,
    operatorRecoveryId: null,
    ...newLoginFields(spec.accountId),
    createdAt: FieldValue.serverTimestamp(),
    createdBy,
    lastLoginAt: null,
  };
}

/**
 * Reads users/{accountId}, settings/app (initial-login window) and the default login id reservation. Call before
 * any writes in the transaction.
 */
export async function prepareEnsurePositionAccount(tx: Transaction, spec: PositionAccountSpec): Promise<EnsurePrep> {
  const [snap, settings] = await Promise.all([tx.get(userRef(spec.accountId)), tx.get(db.doc("settings/app"))]);
  const days = Number(settings.get("initialLoginDays") ?? LIMITS.initialLoginDays) || LIMITS.initialLoginDays;
  const exists = snap.exists;
  const loginId = defaultLoginId(spec.accountId);
  const res = exists ? null : await readReservationTx(tx, loginId);
  const loginIdConflict = !!res && !reservationFreeFor(res, spec.accountId);
  return {
    exists,
    loginIdConflict,
    commit(tx2, actor) {
      if (exists) return;
      if (loginIdConflict) precondition("login_id_taken", "기본 로그인 아이디를 다른 계정이 쓰고 있습니다.");
      const by = actor === "system" ? "system" : actor.accountId;
      tx2.create(userRef(spec.accountId), newAccountDoc(spec, days, by));
      tx2.set(loginIdRef(loginId), reservationDoc(spec.accountId, loginId));
      writeAudit(tx2, {
        action: "account.create",
        actor,
        target: `users/${spec.accountId}`,
        details: { accountType: spec.accountType, scopeCode: spec.scopeCode },
      });
    },
  };
}

export interface ClosePrep {
  /** false if the account does not exist or is already closed (commit is then a no-op). */
  needed: boolean;
  /** Common revoke transition to `closed` (9.9, 9.12). */
  commit(tx: Transaction, actor: { accountId: string; authUid: string } | "system", reason?: string): { retiredUid: string | null };
}

/**
 * Used by codes module when a deactivated committee/department has no unfinished claims (6.7, 9.9): close its
 * chair/leader account. READS only; refuses admin/finance accounts. Call disableRetiredLogin(retiredUid) after commit.
 */
export async function prepareClosePositionAccount(tx: Transaction, accountId: string): Promise<ClosePrep> {
  const snap = await tx.get(userRef(accountId));
  const c = await readRoleCounters(tx);
  const u = snap.data() as UserDoc | undefined;
  if (u && u.accountType !== "dept" && u.accountType !== "chair") precondition("wrong_account_type");
  const needed = !!u && u.status !== "closed";
  return {
    needed,
    commit(tx2, actor, reason) {
      if (!u || !needed) return { retiredUid: null };
      checkRevoke(u, c, "close", null);
      return commitRevoke(tx2, u, c, {
        newStatus: "closed",
        audit: { action: "account.close", actor, reason: reason ?? null, details: { previousStatus: u.status } },
        extra: { resettingFor: null },
      });
    },
  };
}
