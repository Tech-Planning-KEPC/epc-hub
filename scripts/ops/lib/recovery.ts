// recovering exit and verify_failed settling (design 9.10.2 F "recovering을 끝내는 조건", failure.settled ①②③).
import type { Gcp, ServiceAccount } from "./gcp.ts";
import { stabilitySnapshot } from "./liveCheck.ts";
import { LostOwnership, type OpsSession } from "./lockStore.ts";
import { sameSnapshot, shortName, unfinished, type Check } from "./operations.ts";
import { revokeOwnRun, runAccountAlive } from "./runAccount.ts";
import { effectiveGrantExpiresAt, FENCE_MIN_REMAINING_MS, MAX_CLOCK_SKEW_MS, STABILITY_INTERVAL_MS, type Clock } from "./time.ts";

export interface ExternalCtx {
  gcp: Gcp;
  clock: Clock;
  project: string;
  region: string;
  functions: string[];
  log: (s: string) => void;
}

/**
 * External checks, independent of the previous owner's records except the operation names:
 *  ① every recorded operation is done  ② no unfinished Functions / Cloud Run operation in the project
 *  ③ rules release updateTime (and every function's revision/traffic) equal in two reads 5 minutes apart.
 */
export async function externalChecks(c: ExternalCtx, recordedOps: string[]): Promise<Check> {
  for (const name of recordedOps) {
    const op = await c.gcp.getFunctionOperation(name);
    if (!op.done) return { ok: false, reason: `recorded operation ${shortName(name)} still running` };
  }
  const pending = async (): Promise<Check> => {
    const cf = unfinished(await c.gcp.listFunctionOperations(c.project, c.region));
    if (cf.length) return { ok: false, reason: `functions operations in progress: ${cf.map((o) => shortName(o.name)).join(", ")}` };
    const run = unfinished(await c.gcp.listRunOperations(c.project, c.region));
    if (run.length) return { ok: false, reason: `Cloud Run operations in progress: ${run.map((o) => shortName(o.name)).join(", ")}` };
    return { ok: true };
  };
  const p1 = await pending();
  if (!p1.ok) return p1;
  const a = await stabilitySnapshot(c.gcp, c.project, c.region, c.functions);
  c.log(`stability: first read done, second read in ${STABILITY_INTERVAL_MS / 60000} minutes`);
  await c.clock.sleep(STABILITY_INTERVAL_MS);
  const b = await stabilitySnapshot(c.gcp, c.project, c.region, c.functions);
  const s = sameSnapshot(a, b);
  if (!s.ok) return s;
  return pending();
}

/**
 * As the recovering owner: wait until a fence (server time) is at or past the deadline, then run the external
 * checks; repeat until they pass, then become held. Nobody sends cloud changes meanwhile. Gives up after maxWaitMs
 * (the lock stays recovering under this owner until its lease ends).
 */
export async function recoverToHeld(session: OpsSession, c: ExternalCtx, maxWaitMs: number): Promise<void> {
  const giveUp = c.clock.now() + maxWaitMs;
  for (;;) {
    // Renews the recovering lease when under 10 minutes are left (the 10-minute timer is not relied on alone).
    const t = await session.fence(FENCE_MIN_REMAINING_MS);
    const lock = await session.readLock();
    if (!lock || lock.owner !== session.owner) throw new LostOwnership("lock taken during recovery");
    if (lock.deadline != null && t < lock.deadline) {
      const wait = Math.min(lock.deadline - t + 1000, 5 * 60_000);
      c.log(`recovering: waiting until ${new Date(lock.deadline).toISOString()}`);
      if (c.clock.now() + wait > giveUp) throw new Error(`recovery not finished within the wait limit; lock stays recovering (owner ${session.owner})`);
      await c.clock.sleep(wait);
      continue;
    }
    const chk = await externalChecks(c, lock.operations);
    if (chk.ok) {
      await session.finishRecovery(t);
      c.log("recovering: external checks passed; lock held");
      return;
    }
    c.log(`recovering: not yet (${chk.reason})`);
    if (c.clock.now() + 5 * 60_000 > giveUp) throw new Error(`recovery not finished: ${chk.reason}; lock stays recovering (owner ${session.owner})`);
    await c.clock.sleep(5 * 60_000);
  }
}

/**
 * After markVerifyFailed: try to settle. ① delete own account (uniqueId) and bindings ② wait until grantExpiresAt
 * passes ③ write checkStartedAt (>= grantExpiresAt) then run the external checks; settled: true only if all pass.
 * Returns whether it settled. Any problem leaves settled: false (the safe default).
 */
export async function settleFailure(session: OpsSession, c: ExternalCtx, sa: ServiceAccount | null, actAs: string[], accountVanished: boolean): Promise<boolean> {
  if (accountVanished || !sa) {
    c.log("settle: own run account vanished or unknown; leaving settled: false");
    return false;
  }
  try {
    // A run account that disappeared under us (someone else deleted it) means we cannot vouch for what ran as it.
    if (!(await runAccountAlive(c.gcp, c.project, sa))) {
      c.log("settle: own run account is gone (deleted by someone else); leaving settled: false");
      return false;
    }
    await revokeOwnRun(c.gcp, c.project, sa, actAs);
    c.log(`settle ①: deleted ${sa.email} and its bindings`);
    for (;;) {
      const lock = await session.readLock();
      if (!lock || lock.owner !== session.owner || lock.state !== "verify_failed") throw new LostOwnership("lock changed while settling");
      const g = effectiveGrantExpiresAt(lock);
      const now = c.clock.now();
      if (now < g + MAX_CLOCK_SKEW_MS + 1000) {
        c.log(`settle ②: waiting for the grant to expire at ${new Date(g).toISOString()}`);
        await c.clock.sleep(g + MAX_CLOCK_SKEW_MS + 1000 - now);
        continue;
      }
      const { checkStartedAt, lock: l2 } = await session.markCheckStarted();
      if (checkStartedAt < effectiveGrantExpiresAt(l2)) {
        c.log("settle ③: checkStartedAt < grantExpiresAt; leaving settled: false");
        return false;
      }
      break;
    }
    const lock = await session.readLock();
    const chk = await externalChecks(c, lock?.operations ?? []);
    if (!chk.ok) {
      c.log(`settle ③: ${chk.reason}; leaving settled: false`);
      return false;
    }
    await session.settle();
    c.log("settle: settled: true (external changes confirmed; only verification failed)");
    return true;
  } catch (e) {
    c.log(`settle: ${(e as Error).message}; leaving settled: false`);
    return false;
  }
}
