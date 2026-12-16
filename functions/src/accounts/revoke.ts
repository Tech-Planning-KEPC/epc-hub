// 9.12 로그인 연결 폐기: one transaction shared by reset, quarantine, suspend, close (and operator recovery).
// epoch +1, authUid cleared, the login's authAccounts doc -> retired, status change, roles/finance and
// settings/admins upkeep with their guards (6.7, 9.9), audit. Auth user disabling happens afterwards (cleanup).
import { applyRetireDevices, type RetireDevices } from "./remember";
import type { Transaction } from "firebase-admin/firestore";
import type { AccountStatus } from "../shared/constants";
import { FieldValue } from "../lib/firebase";
import { precondition } from "../lib/errors";
import { writeAudit, type AuditEntry } from "../lib/audit";
import { adminsRef, authAccountRef, epochOf, financeRef, getUserTx, userRef, type FinanceRoleDoc, type UserDoc } from "./model";
import type { AdminsSettings, AuthAccount } from "../shared/types";
import { isProcessable } from "./processable";
import { authOps } from "./authOps";
import { db } from "../lib/firebase";

export interface RoleCounters {
  finance: { activeAccounts: number; openWork: number };
  admins: string[];
}

/** Reads roles/finance and settings/admins (both may be missing). Call before writes. */
export async function readRoleCounters(tx: Transaction): Promise<RoleCounters> {
  const [f, a] = await Promise.all([tx.get(financeRef()), tx.get(adminsRef())]);
  const fd: Partial<FinanceRoleDoc> = f.data() ?? {};
  const ad: Partial<AdminsSettings> = a.data() ?? {};
  return {
    finance: { activeAccounts: Number(fd.activeAccounts ?? 0), openWork: Number(fd.openWork ?? 0) },
    admins: Array.isArray(ad.active) ? ad.active : [],
  };
}

export type RevokeKind = "reset" | "quarantine" | "suspend" | "close" | "operator";

export interface RevokeCheck {
  /**
   * Revoking the last processable finance account while finance work is open (quarantine) or at all (reset):
   * allowed, admins get an alarm (6.7, 9.14.10 C 마지막 재정부).
   */
  lastFinanceAlarm: boolean;
  /** The target is the only processable finance account (after this revoke nobody can process finance work). */
  lastFinance: boolean;
}

/**
 * Processable finance accounts right now (9.14.10 C: the finance head count uses "처리할 수 있는 사람"). Transaction
 * reads only; call before any write. Two equality filters (served by single-field indexes).
 */
export async function readProcessableFinanceIdsTx(tx: Transaction): Promise<string[]> {
  const snap = await tx.get(db.collection("users").where("accountType", "==", "finance").where("status", "==", "active"));
  const out: string[] = [];
  for (const d of snap.docs) {
    const u = d.data() as UserDoc;
    const a = u.authUid ? (((await tx.get(authAccountRef(u.authUid))).data() as AuthAccount | undefined) ?? null) : null;
    if (isProcessable(u, a)) out.push(d.id);
  }
  return out;
}

/**
 * Guards shared by every revoke (9.9, 6.7). Throws a precondition error if not allowed.
 * - Admins cannot revoke themselves; the last active admin is protected (except operator recovery).
 * - Last finance account: with `processableFinance` (readProcessableFinanceIdsTx) "last" means the target is the only
 *   processable finance account (9.14.10 C); without it the roles/finance counter is used (legacy callers).
 *   reset: allowed, admin alarm (9.14.10 C replaces the 9.4 refusal). quarantine: allowed, alarm when work is open.
 *   suspend/close: refused while finance work is open.
 */
export function checkRevoke(u: UserDoc, c: RoleCounters, kind: RevokeKind, actorAccountId: string | null, processableFinance?: string[]): RevokeCheck {
  if (actorAccountId && actorAccountId === u.accountId && kind !== "operator") {
    precondition("self_action", "자기 계정에는 할 수 없습니다.");
  }
  if (u.accountType === "admin" && kind !== "operator") {
    const remaining = c.admins.filter((id) => id !== u.accountId);
    if (c.admins.includes(u.accountId) && remaining.length === 0) {
      precondition("last_admin", "마지막 관리자 계정입니다. 다른 관리자를 먼저 개통해 주세요.");
    }
  }
  let lastFinanceAlarm = false;
  let lastFinance = false;
  if (u.accountType === "finance") {
    lastFinance = processableFinance
      ? processableFinance.length === 1 && processableFinance[0] === u.accountId
      : u.status === "active" && c.finance.activeAccounts - 1 <= 0;
    if (lastFinance && kind === "reset") lastFinanceAlarm = true;
    else if (lastFinance && c.finance.openWork > 0) {
      if (kind === "quarantine") lastFinanceAlarm = true;
      else precondition("last_finance_has_work", "재정부 단계에 처리할 청구가 남아 있어 마지막 재정부 계정은 바꿀 수 없습니다.", {
        openWork: c.finance.openWork,
      });
    }
  }
  return { lastFinanceAlarm, lastFinance };
}

export interface RevokeCommit {
  newStatus: AccountStatus;
  audit: Omit<AuditEntry, "target">;
  extra?: Record<string, unknown>;
}

/**
 * Writes of the common transition. `u`, `c` and `devices` (readRetireDevicesTx(tx, u.authUid)) must have been read in
 * this transaction. 9.10.2 E: the retired login gets retiredFor = account_ended and its active remembered devices end.
 */
export function commitRevoke(tx: Transaction, u: UserDoc, c: RoleCounters, w: RevokeCommit, devices: RetireDevices): { retiredUid: string | null } {
  const retiredUid = u.authUid ?? null;
  tx.update(userRef(u.accountId), {
    credentialControl: { epoch: epochOf(u) + 1, opId: null },
    authUid: null,
    status: w.newStatus,
    ...(w.extra ?? {}),
  });
  if (retiredUid) {
    tx.set(
      authAccountRef(retiredUid),
      { status: "retired", retiredAt: FieldValue.serverTimestamp(), needsAuthDisable: true },
      { merge: true },
    );
    applyRetireDevices(tx, devices.uid === retiredUid ? devices : { uid: retiredUid, docs: [] }, "account_ended", u.accountId);
  }
  if (u.accountType === "finance" && u.status === "active") {
    tx.set(financeRef(), { activeAccounts: Math.max(0, c.finance.activeAccounts - 1) }, { merge: true });
  }
  if (u.accountType === "admin" && c.admins.includes(u.accountId)) {
    tx.set(adminsRef(), { active: c.admins.filter((id) => id !== u.accountId) }, { merge: true });
  }
  writeAudit(tx, { ...w.audit, target: `users/${u.accountId}` });
  return { retiredUid };
}

/** Convenience for callers that need nothing else in the transaction. */
export async function prepareRevoke(tx: Transaction, accountId: string) {
  const u = await getUserTx(tx, accountId);
  const c = await readRoleCounters(tx);
  return { u, c };
}

/**
 * Cleanup after a revoke (9.4 2단계 / 9.11 4): disable the retired Auth user and revoke its refresh tokens.
 * Safe to repeat; marks authAccounts.needsAuthDisable=false when done. Failures leave it for cleanupAuthAccounts.
 */
export async function disableRetiredLogin(uid: string | null): Promise<boolean> {
  if (!uid) return true;
  try {
    await authOps.disableLoginUser(uid);
    await authAccountRef(uid).set({ needsAuthDisable: false, authDisabledAt: FieldValue.serverTimestamp() }, { merge: true });
    return true;
  } catch {
    return false;
  }
}

/** Disable every retired login of an account that still needs it (resume of a half-finished reset). */
export async function disableRetiredLoginsOf(accountId: string): Promise<boolean> {
  const snap = await db.collection("authAccounts").where("accountId", "==", accountId).where("needsAuthDisable", "==", true).get();
  let ok = true;
  for (const d of snap.docs) ok = (await disableRetiredLogin(d.id)) && ok;
  return ok;
}
