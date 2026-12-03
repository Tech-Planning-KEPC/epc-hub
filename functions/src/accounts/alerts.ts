// Read-only finders for the jobs module's daily alerts (design.md 8장 알림표, 9.3, 9.11, 11장 dailyJobs).
// The jobs module owns scheduling, dedupe and the mail events; these only say what is due.
//   credential_op_stuck   -> findStuckCredentialOps(now)   data: { count: result.count }
import { db } from "../lib/firebase";
import { MISSING_RECHECK_DAYS } from "./cleanup";
import type { CredentialOpDoc, OpKind } from "./model";
import type { AccountType } from "../shared/constants";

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
