// Pure state machine of the ops lock settings/opsLock (design 9.10.2 F "배포 순서" 3 and "이미 보낸 클라우드 변경과 복구 상태").
// No I/O here: lockStore.ts runs these decisions inside Firestore transactions, with the transaction's commit time as
// the server clock. Times are epoch milliseconds.
import { effectiveGrantExpiresAt, LEASE_MS, recoverDeadline } from "./time.ts";

export type LockStateName = "held" | "verify_failed" | "recovering";
export type OpsCommand = "deploy" | "open-remember-device" | "released";

export interface LockFailure {
  cause: string;
  at: number | null;
  settled: boolean;
  checkStartedAt: number | null;
}

export interface OpsLock {
  /** 64-bit+ random of the run that holds it; "" after a manual release (waiting for a new owner). */
  owner: string;
  command: OpsCommand | string;
  leaseUntil: number;
  state: LockStateName;
  /** Cloud operation names recorded by fenced transactions (kept through `recovering` for the external check). */
  operations: string[];
  /** `recovering` only: the new owner waits until this time. */
  deadline: number | null;
  /** Latest IAM condition expiry this or a previous owner tried to write (written before setIamPolicy). */
  grantExpiresAt: number | null;
  failure: LockFailure | null;
}

export interface Me {
  owner: string;
  command: OpsCommand;
}

export type AcquireDecision =
  | { kind: "take"; next: OpsLock }
  | { kind: "recover"; next: OpsLock }
  | { kind: "busy"; reason: string };

const freshHeld = (me: Me, now: number): OpsLock => ({
  owner: me.owner,
  command: me.command,
  leaseUntil: now + LEASE_MS,
  state: "held",
  operations: [],
  deadline: null,
  grantExpiresAt: null,
  failure: null,
});

/** A verify_failed record that the failing run settled correctly: settled AND checkStartedAt >= grantExpiresAt. */
export function settledTakeoverAllowed(lock: OpsLock): boolean {
  const f = lock.failure;
  if (!f || f.settled !== true || f.checkStartedAt == null) return false;
  return f.checkStartedAt >= effectiveGrantExpiresAt(lock);
}

function toRecovering(cur: OpsLock, me: Me, now: number, deadline: number): OpsLock {
  return {
    ...cur,
    owner: me.owner,
    command: me.command,
    state: "recovering",
    leaseUntil: now + LEASE_MS,
    deadline,
    operations: [...cur.operations],
  };
}

/**
 * Decide what a new command does with the current lock (or none).
 *  - none                                   -> take (held)
 *  - held, lease valid                      -> busy
 *  - held, lease expired                    -> recover, deadline = recoverDeadline (leaseUntil + 15 min)
 *  - recovering, owner set and lease valid  -> busy
 *  - recovering with a failure record, not deploy -> busy (a verify_failed incident taken over by a deploy that
 *                                             then died: only scripts/deploy.sh may continue it, never clear it)
 *  - recovering otherwise (released/dead)   -> recover, deadline = max(old deadline, recoverDeadline)
 *  - verify_failed, not deploy              -> busy (only scripts/deploy.sh takes over)
 *  - verify_failed, deploy, settled ok      -> take (held)
 *  - verify_failed, deploy, otherwise       -> recover, deadline = max(grantExpiresAt, leaseUntil + 8 min) + 7 min
 */
export function decideAcquire(cur: OpsLock | null, now: number, me: Me): AcquireDecision {
  if (!cur) return { kind: "take", next: freshHeld(me, now) };
  if (cur.owner === me.owner) return { kind: "busy", reason: "owner collision (same owner value already in the lock)" };
  switch (cur.state) {
    case "held":
      if (cur.leaseUntil > now) return { kind: "busy", reason: `held by ${cur.command} (${cur.owner}) until ${iso(cur.leaseUntil)}` };
      return { kind: "recover", next: toRecovering(cur, me, now, recoverDeadline(cur)) };
    case "recovering":
      if (cur.owner && cur.leaseUntil > now) {
        return { kind: "busy", reason: `recovering by ${cur.command} (${cur.owner}) until ${iso(cur.leaseUntil)}` };
      }
      if (cur.failure && me.command !== "deploy") {
        const what = cur.failure.settled ? "settled" : "unsettled";
        return { kind: "busy", reason: `recovering from a verify_failed incident (${what}: ${cur.failure.cause || "no cause"}): only scripts/deploy.sh may take over` };
      }
      return { kind: "recover", next: toRecovering(cur, me, now, Math.max(cur.deadline ?? 0, recoverDeadline(cur))) };
    case "verify_failed":
      if (me.command !== "deploy") {
        return { kind: "busy", reason: `verify_failed (${cur.failure?.cause ?? "no failure record"}): only scripts/deploy.sh may take over` };
      }
      if (settledTakeoverAllowed(cur)) return { kind: "take", next: freshHeld(me, now) };
      return { kind: "recover", next: toRecovering(cur, me, now, Math.max(cur.deadline ?? 0, recoverDeadline(cur))) };
    default:
      return { kind: "busy", reason: `unknown lock state ${(cur as OpsLock).state}` };
  }
}

export type FenceResult = { ok: true } | { ok: false; reason: string };

/**
 * Ownership check done inside every fenced transaction: same owner, expected state and (unless the state is
 * verify_failed, which has no lease) a lease that has not passed at the transaction's server time.
 */
export function checkFence(cur: OpsLock | null, owner: string, expect: LockStateName, serverNow: number): FenceResult {
  if (!cur) return { ok: false, reason: "lock missing" };
  if (cur.owner !== owner) return { ok: false, reason: `lock owner is ${cur.owner || "(released)"}` };
  if (cur.state !== expect) return { ok: false, reason: `lock state is ${cur.state}, expected ${expect}` };
  if (expect !== "verify_failed" && !(cur.leaseUntil > serverNow)) return { ok: false, reason: "lease expired" };
  return { ok: true };
}

/** Lease renewal: never shortens. */
export const renewed = (cur: OpsLock, now: number): OpsLock => ({ ...cur, leaseUntil: Math.max(cur.leaseUntil, now + LEASE_MS) });

export const needsRenewal = (cur: OpsLock, serverNow: number, minRemaining: number) => cur.leaseUntil - serverNow < minRemaining;

/** grantExpiresAt keeps the latest expiry that may still be valid. */
export const withGrant = (cur: OpsLock, planned: number): OpsLock => ({
  ...cur,
  grantExpiresAt: Math.max(cur.grantExpiresAt ?? 0, planned),
});

export const withOperation = (cur: OpsLock, name: string): OpsLock =>
  cur.operations.includes(name) ? cur : { ...cur, operations: [...cur.operations, name] };

/** held -> verify_failed. leaseUntil is NOT extended. failure.at is the commit time (server timestamp). */
export const toVerifyFailed = (cur: OpsLock, cause: string): OpsLock => ({
  ...cur,
  state: "verify_failed",
  failure: { cause, at: null, settled: false, checkStartedAt: null },
});

/** Settling step ③ start: allowed only for an unsettled failure of this owner whose checkStartedAt is not yet set. */
export function canMarkCheckStarted(cur: OpsLock): FenceResult {
  if (!cur.failure) return { ok: false, reason: "no failure record" };
  if (cur.failure.settled) return { ok: false, reason: "already settled" };
  return { ok: true };
}

/** Settling: checkStartedAt (server time) must be >= grantExpiresAt, otherwise the record stays unsettled. */
export function canSettle(cur: OpsLock): FenceResult {
  const f = cur.failure;
  if (!f) return { ok: false, reason: "no failure record" };
  if (f.checkStartedAt == null) return { ok: false, reason: "checkStartedAt missing" };
  if (f.checkStartedAt < effectiveGrantExpiresAt(cur)) return { ok: false, reason: "checkStartedAt < grantExpiresAt" };
  return { ok: true };
}

export const settled = (cur: OpsLock): OpsLock => ({ ...cur, failure: { ...(cur.failure as LockFailure), settled: true } });

/** recovering -> held once the deadline passed and the external checks were all confirmed. */
export function canFinishRecovery(cur: OpsLock, serverNow: number): FenceResult {
  if (cur.deadline == null) return { ok: false, reason: "no deadline" };
  if (serverNow < cur.deadline) return { ok: false, reason: `deadline ${iso(cur.deadline)} not reached` };
  return { ok: true };
}

export const recoveredToHeld = (cur: OpsLock): OpsLock => ({
  ...cur,
  state: "held",
  operations: [],
  deadline: null,
  grantExpiresAt: null,
  failure: null,
});

/**
 * scripts/ops-lock release --owner <owner>: never frees the lock outright. It becomes `recovering` without an owner,
 * deadline = max(old deadline, recoverDeadline); the next command takes it over and waits for that deadline.
 */
export function manualRelease(cur: OpsLock | null, owner: string): { ok: true; next: OpsLock } | { ok: false; reason: string } {
  if (!cur) return { ok: false, reason: "no lock" };
  if (!owner) return { ok: false, reason: "--owner is required" };
  if (cur.owner !== owner) return { ok: false, reason: `owner mismatch: the lock is owned by ${cur.owner || "(released)"}` };
  return {
    ok: true,
    next: {
      ...cur,
      owner: "",
      command: "released",
      state: "recovering",
      leaseUntil: 0,
      deadline: Math.max(cur.deadline ?? 0, recoverDeadline(cur)),
    },
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
