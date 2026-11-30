// Read-only finders for the jobs module's daily alerts (design.md 8장 알림표, 9.3, 9.11, 11장 dailyJobs).
// The jobs module owns scheduling, dedupe and the mail events; these only say what is due.
//   credential_op_stuck   -> findStuckCredentialOps(now)   data: { count: result.count }
//   initial_login_expired -> findExpiredInitialLogins(now) data: { accountIds: result.accountIds }
import { db } from "../lib/firebase";
import { MISSING_RECHECK_DAYS } from "./cleanup";
import type { CredentialOpDoc, OpKind, UserDoc } from "./model";
import { LIMITS, type AccountType } from "../shared/constants";

const DAY = 86400_000;
/** A finished/expired op whose stray attempts are still not closed after this long is stuck (7-day recheck + slack). */
export const CLEANUP_STUCK_DAYS = MISSING_RECHECK_DAYS + 2;

export interface StuckCredentialOp {
  opId: string;
  accountId: string;
  accountType: AccountType;
  kind: OpKind;
  status: CredentialOpDoc["status"];
  /** open_past_expiry: cleanupAuthAccounts never expired it. cleanup_pending: stray attempts not reclaimed/closed. */
  reason: "open_past_expiry" | "cleanup_pending";
  expiresAt: number;
  /** Attempts that are neither the winner nor closed by cleanup. */
  openAttempts: number;
}

/**
 * credential_op_stuck (9.11): ops that cleanup should have finished but did not.
 * - status "open" and expiresAt <= now (the 03:30 cleanup normally expires them first), or
 * - needsCleanup still true more than CLEANUP_STUCK_DAYS after the op ended (done/expired/superseded).
 * Ops still inside their time window are in progress and never listed.
 */
export async function findStuckCredentialOps(now: Date = new Date()): Promise<{ count: number; items: StuckCredentialOp[] }> {
  const nowMs = now.getTime();
  const [open, pending] = await Promise.all([
    db.collection("credentialOps").where("status", "==", "open").get(),
    db.collection("credentialOps").where("needsCleanup", "==", true).get(),
  ]);
  const seen = new Map<string, StuckCredentialOp>();
  const item = (id: string, op: CredentialOpDoc, reason: StuckCredentialOp["reason"]): StuckCredentialOp => ({
    opId: id,
    accountId: op.accountId,
    accountType: op.accountType,
    kind: op.kind,
    status: op.status,
    reason,
    expiresAt: op.expiresAt?.toMillis() ?? 0,
    openAttempts: (op.attempts ?? []).filter((a) => a.status !== "winner" && !a.closed).length,
  });
  for (const d of open.docs) {
    const op = d.data() as CredentialOpDoc;
    if ((op.expiresAt?.toMillis() ?? 0) <= nowMs) seen.set(d.id, item(d.id, op, "open_past_expiry"));
  }
  for (const d of pending.docs) {
    if (seen.has(d.id)) continue;
    const op = d.data() as CredentialOpDoc;
    if (op.status === "open") continue; // handled above (still in its window, or already listed)
    const endedMs = Math.min(op.doneAt?.toMillis() ?? Infinity, op.expiresAt?.toMillis() ?? Infinity);
    if (Number.isFinite(endedMs) && nowMs - endedMs >= CLEANUP_STUCK_DAYS * DAY) seen.set(d.id, item(d.id, op, "cleanup_pending"));
  }
  const items = [...seen.values()].sort((a, b) => a.expiresAt - b.expiresAt);
  return { count: items.length, items };
}

export interface ExpiredInitialLogin {
  accountId: string;
  accountType: AccountType;
  scopeCode: string | null;
  label: string;
  /** expired: initialLoginUntil passed (or none set). locked: 5 wrong passwords (9.2). Locked wins when both. */
  reason: "expired" | "locked";
  initialLoginUntil: number | null;
  failures: number;
}

/**
 * initial_login_expired (9.3, 8장 "초기 로그인 기한 지남·잠김"): unregistered accounts that can no longer use initial
 * login, because the 14-day window passed or 5 failures locked it. The admin fixes them with 등록 권한 재발급.
 * Accounts with a registration in progress are not `unregistered` (pending_approval) and are not listed.
 */
export async function findExpiredInitialLogins(
  now: Date = new Date(),
): Promise<{ accountIds: string[]; items: ExpiredInitialLogin[] }> {
  const nowMs = now.getTime();
  const snap = await db.collection("users").where("status", "==", "unregistered").get();
  const items: ExpiredInitialLogin[] = [];
  for (const d of snap.docs) {
    const u = d.data() as UserDoc;
    const until = u.initialLoginUntil?.toMillis() ?? null;
    const failures = Number(u.initialLoginFailures ?? 0);
    const locked = failures >= LIMITS.initialLoginMaxFailures;
    const expired = until === null || until <= nowMs;
    if (!locked && !expired) continue;
    items.push({
      accountId: u.accountId ?? d.id,
      accountType: u.accountType,
      scopeCode: u.scopeCode ?? null,
      label: u.label ?? d.id,
      reason: locked ? "locked" : "expired",
      initialLoginUntil: until,
      failures,
    });
  }
  items.sort((a, b) => a.accountId.localeCompare(b.accountId));
  return { accountIds: items.map((i) => i.accountId), items };
}
