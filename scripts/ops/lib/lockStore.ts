// Fenced transactions on settings/opsLock (design 9.10.2 F). Every write here re-reads the lock in a Firestore
// transaction and checks owner, expected state and an unexpired lease (lock.ts checkFence) before writing; otherwise it
// writes nothing and throws LostOwnership. The fence time is the transaction's commit time (server clock).
//
// Lease check inside a transaction: the commit time is not known before commit, so the transaction requires
// leaseUntil > local now + MAX_CLOCK_SKEW + LEASE_CHECK_MARGIN (local clock is kept within 30 s of the server by the
// skew check), and after commit it re-checks leaseUntil > commitTime; a late commit is treated as lost ownership
// (stop, write nothing more).
import type { FirestoreClient, FsTx } from "./firestore.ts";
import {
  canFinishRecovery,
  canMarkCheckStarted,
  canSettle,
  checkFence,
  decideAcquire,
  needsRenewal,
  recoveredToHeld,
  renewed,
  settled,
  toVerifyFailed,
  withGrant,
  withOperation,
  type LockStateName,
  type Me,
  type OpsLock,
} from "./lock.ts";
import type { LiveRelease } from "./operations.ts";
import { MAX_CLOCK_SKEW_MS, REFENCE_AFTER_MS, RENEW_EVERY_MS, SECOND, skewOk, type Clock } from "./time.ts";

export const LOCK_PATH = "settings/opsLock";
export const LIVE_RELEASE_PATH = "settings/liveRelease";
export const FEATURES_PATH = "settings/features";
const LEASE_CHECK_MARGIN_MS = 5 * SECOND;

export class LostOwnership extends Error {}
export class LockBusy extends Error {}

const ms = (d: unknown): number | null => (d instanceof Date ? d.getTime() : typeof d === "number" ? d : null);
const date = (n: number | null) => (n == null ? null : new Date(n));

export function decodeLock(d: Record<string, any> | null): OpsLock | null {
  if (!d) return null;
  return {
    owner: String(d.owner ?? ""),
    command: String(d.command ?? ""),
    leaseUntil: ms(d.leaseUntil) ?? 0,
    state: d.state,
    operations: Array.isArray(d.operations) ? d.operations.map(String) : [],
    deadline: ms(d.deadline),
    grantExpiresAt: ms(d.grantExpiresAt),
    failure: d.failure
      ? { cause: String(d.failure.cause ?? ""), at: ms(d.failure.at), settled: d.failure.settled === true, checkStartedAt: ms(d.failure.checkStartedAt) }
      : null,
  };
}

export function encodeLock(l: OpsLock): Record<string, any> {
  return {
    owner: l.owner,
    command: l.command,
    leaseUntil: new Date(l.leaseUntil),
    state: l.state,
    operations: l.operations,
    deadline: date(l.deadline),
    grantExpiresAt: date(l.grantExpiresAt),
    failure: l.failure
      ? { cause: l.failure.cause, at: date(l.failure.at), settled: l.failure.settled, checkStartedAt: date(l.failure.checkStartedAt) }
      : null,
  };
}

export function randomOwner(): string {
  // 128 bits, lowercase hex (>= 64 bits required).
  return crypto.getRandomValues(new Uint8Array(16)).reduce((s, b) => s + b.toString(16).padStart(2, "0"), "");
}

type Mutation = { next?: OpsLock | "delete"; serverTimeFields?: string[]; extra?: (tx: FsTx, cur: OpsLock) => Promise<void> | void };
type Expect = LockStateName | (() => LockStateName);
interface FenceOpts {
  /** Session state change applied after a successful commit INSIDE the serialized job (no renew slips in between). */
  then?: () => void;
  /** Check the clock skew with a write-free transaction first (before side-effect writes to other documents). */
  precheckSkew?: boolean;
}

/**
 * A copy of `doc` without the dotted `paths`. A field that gets a REQUEST_TIME transform must not also be written
 * with a value (not even null) in the same write: Firestore rejects a write that both sets and transforms one field
 * path. Every write with serverTimeFields goes through this, so the field gets ONLY the transform.
 */
export function withoutPaths(doc: Record<string, any>, paths: string[]): Record<string, any> {
  const out = structuredClone(doc);
  for (const p of paths) {
    const parts = p.split(".");
    let o: any = out;
    for (const k of parts.slice(0, -1)) {
      o = o?.[k];
      if (o == null || typeof o !== "object") break;
    }
    if (o != null && typeof o === "object") delete o[parts[parts.length - 1]];
  }
  return out;
}

export interface SessionOpts {
  fs: FirestoreClient;
  clock: Clock;
  owner: string;
  command: Me["command"];
  log?: (s: string) => void;
}

export class OpsSession {
  readonly owner: string;
  readonly command: Me["command"];
  private fs: FirestoreClient;
  private clock: Clock;
  private log: (s: string) => void;
  expect: LockStateName = "held";
  lastFence: { server: number; local: number } | null = null;
  lost = false;
  /** Set once release() deleted the lock: later renew ticks do nothing. */
  finished = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  /**
   * Every fenced transaction (and the renew tick) runs one at a time, in call order. A renewal that started before a
   * state change (held -> verify_failed, recovering -> held, release) therefore reads the state that change left,
   * instead of failing its fence on a stale expected state and marking the session lost.
   */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(o: SessionOpts) {
    this.fs = o.fs;
    this.clock = o.clock;
    this.owner = o.owner;
    this.command = o.command;
    this.log = o.log ?? (() => undefined);
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async readLock(): Promise<OpsLock | null> {
    return decodeLock(await this.fs.get(LOCK_PATH));
  }

  /**
   * Clock skew pre-check before a write with side effects: a transaction without writes gives the server time
   * (commit time) at no cost to the lock. If this backend gives no commit time for an empty commit the pre-check is
   * skipped; the post-commit check of the real write still applies.
   */
  async checkClockSkew(): Promise<void> {
    let before = 0;
    let commitTime: number;
    try {
      ({ commitTime } = await this.fs.runTransaction(async (tx) => {
        before = this.clock.now(); // recaptured on every retry of the transaction
        await tx.get(LOCK_PATH);
      }));
    } catch (e) {
      if (/no commitTime/.test((e as Error).message)) {
        this.log("NOTE: clock skew pre-check unavailable (empty commit has no commit time); relying on the post-commit check");
        return;
      }
      throw e;
    }
    this.checkSkew(commitTime, before, this.clock.now());
  }

  /** Take the lock (held) or become the recovering owner. Throws LockBusy. */
  async acquire(): Promise<{ state: "held" | "recovering"; lock: OpsLock }> {
    const me: Me = { owner: this.owner, command: this.command };
    // Skew first: a machine whose clock is off never writes the lock at all (design H).
    await this.checkClockSkew();
    let local = 0;
    const { result, commitTime } = await this.fs.runTransaction(async (tx) => {
      local = this.clock.now(); // local-before of the attempt that commits (recaptured on each retry)
      const cur = decodeLock(await tx.get(LOCK_PATH));
      // Server time is unknown before commit: judge expiry with local time minus the allowed skew (conservative:
      // a lease is treated as still valid for up to 30 s longer than the server would).
      const d = decideAcquire(cur, local - MAX_CLOCK_SKEW_MS, me);
      if (d.kind === "busy") return d;
      tx.set(LOCK_PATH, withoutPaths(encodeLock(d.next), ["lastFenceAt"]), { serverTimeFields: ["lastFenceAt"] });
      return d;
    });
    if (result.kind === "busy") throw new LockBusy(result.reason);
    try {
      this.afterCommit(commitTime, local);
    } catch (e) {
      // Clock skew: give back a lock we just took fresh (nothing was done under it). A recovering takeover is left
      // as it is: deleting it would lose the recovery deadline; its lease ends and the next command recovers again.
      if (result.kind === "take") {
        await this.fs
          .runTransaction(async (tx) => {
            const cur = decodeLock(await tx.get(LOCK_PATH));
            if (cur && cur.owner === this.owner && cur.state === "held") tx.delete(LOCK_PATH);
          })
          .catch(() => undefined);
      }
      throw e;
    }
    this.expect = result.kind === "take" ? "held" : "recovering";
    this.log(`ops lock ${result.kind === "take" ? "taken" : "taken over for recovery"} (owner ${this.owner})`);
    return { state: this.expect as "held" | "recovering", lock: result.next };
  }

  /** Both the local time before the transaction and the local time after it must be within 30 s of the commit time. */
  private checkSkew(commitTime: number, localBefore: number, localAfter: number) {
    if (!skewOk(commitTime, localBefore) || !skewOk(commitTime, localAfter)) {
      throw new Error(
        `clock skew: server ${new Date(commitTime).toISOString()} vs local ${new Date(localBefore).toISOString()}..${new Date(localAfter).toISOString()} (> 30 s)`,
      );
    }
  }

  private afterCommit(commitTime: number, localBefore: number) {
    const localAfter = this.clock.now();
    this.checkSkew(commitTime, localBefore, localAfter);
    this.lastFence = { server: commitTime, local: localAfter };
  }

  /** Generic fenced transaction, serialized with every other fenced transaction of this session. */
  private fenced(expect: Expect, mutate: (cur: OpsLock) => Mutation, opts: FenceOpts = {}): Promise<{ lock: OpsLock; commitTime: number }> {
    return this.serial(() => this.fencedNow(expect, mutate, opts));
  }

  private async fencedNow(expectArg: Expect, mutate: (cur: OpsLock) => Mutation, opts: FenceOpts = {}): Promise<{ lock: OpsLock; commitTime: number }> {
    if (this.lost) throw new LostOwnership("ownership already lost");
    const expect = typeof expectArg === "function" ? expectArg() : expectArg;
    if (opts.precheckSkew) await this.checkClockSkew();
    let local = 0;
    let leaseUntilRead = 0;
    let after: OpsLock | null = null;
    let outcome: { ok: true } | { ok: false; reason: string } = { ok: true };
    const { commitTime } = await this.fs.runTransaction(async (tx) => {
      local = this.clock.now(); // local-before of the attempt that commits (recaptured on each retry)
      const cur = decodeLock(await tx.get(LOCK_PATH));
      const est = local + MAX_CLOCK_SKEW_MS + LEASE_CHECK_MARGIN_MS;
      outcome = checkFence(cur, this.owner, expect, est);
      if (!outcome.ok) return;
      const m = mutate(cur as OpsLock);
      leaseUntilRead = (cur as OpsLock).leaseUntil;
      if (m.extra) await m.extra(tx, cur as OpsLock);
      if (m.next === "delete") {
        tx.delete(LOCK_PATH);
        after = null;
      } else {
        const next = m.next ?? (cur as OpsLock);
        const timeFields = ["lastFenceAt", ...(m.serverTimeFields ?? [])];
        tx.set(LOCK_PATH, withoutPaths(encodeLock(next), timeFields), { serverTimeFields: timeFields });
        after = next;
      }
    });
    const o = outcome as { ok: true } | { ok: false; reason: string };
    if (!o.ok) {
      this.lost = true;
      this.stopAutoRenew();
      throw new LostOwnership(o.reason);
    }
    if (expect !== "verify_failed" && !(leaseUntilRead > commitTime)) {
      this.lost = true;
      this.stopAutoRenew();
      throw new LostOwnership("fence committed after the lease ended");
    }
    this.afterCommit(commitTime, local);
    opts.then?.();
    return { lock: (after ?? (null as unknown)) as OpsLock, commitTime };
  }

  /**
   * Fence: confirm ownership; renew first when less than `minRemaining` is left. Returns the fence time (server).
   */
  async fence(minRemaining = 0): Promise<number> {
    const renewIfShort = (cur: OpsLock): Mutation =>
      needsRenewal(cur, this.clock.now() + MAX_CLOCK_SKEW_MS, minRemaining) ? { next: renewed(cur, this.clock.now()) } : {};
    let r = await this.fenced(() => this.expect, renewIfShort);
    // Renewal uses the local clock; confirm the lease really has minRemaining at the server fence time.
    if (minRemaining > 0 && this.expect !== "verify_failed" && r.lock.leaseUntil - r.commitTime < minRemaining) {
      r = await this.fenced(() => this.expect, (cur) => ({ next: renewed(cur, this.clock.now()) }));
      if (r.lock.leaseUntil - r.commitTime < minRemaining) throw new Error("could not get the required lease time at the fence");
    }
    return r.commitTime;
  }

  /** Fence again when the last fence is older than 60 s (local elapsed). Returns the latest fence time. */
  async freshFence(minRemaining = 0): Promise<number> {
    if (!this.lastFence || this.clock.now() - this.lastFence.local > REFENCE_AFTER_MS) return this.fence(minRemaining);
    return this.lastFence.server;
  }

  /**
   * Lease renewal. Runs in the session's queue and reads the expected state when its turn comes, so a tick that
   * started before a state change renews against the new state. Nothing to renew after release or in verify_failed
   * (whose leaseUntil is never extended).
   */
  async renew(): Promise<void> {
    await this.serial(async () => {
      if (this.finished || this.expect === "verify_failed") return;
      await this.fencedNow(() => this.expect, (cur) => ({ next: renewed(cur, this.clock.now()) }));
    });
  }

  /**
   * Renew every 10 minutes while the command runs. Lost ownership stops the timer and calls onLost; any other error
   * (network) is reported and retried on the next tick, which still leaves 20 minutes of the 30-minute lease.
   */
  startAutoRenew(onLost: (e: Error) => void) {
    this.stopAutoRenew();
    this.timer = setInterval(() => {
      this.renew().catch((e) => {
        if (e instanceof LostOwnership || this.lost) {
          this.stopAutoRenew();
          onLost(e);
        } else this.log(`WARN: lease renewal failed (${(e as Error).message}); retrying at the next tick`);
      });
    }, RENEW_EVERY_MS);
    (this.timer as any).unref?.();
  }

  stopAutoRenew() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Write grantExpiresAt = max(old, planned) BEFORE the IAM change. */
  async writeGrant(planned: number): Promise<OpsLock> {
    return (await this.fenced(() => this.expect, (cur) => ({ next: withGrant(cur, planned) }))).lock;
  }

  async recordOperation(name: string): Promise<void> {
    await this.fenced(() => this.expect, (cur) => ({ next: withOperation(cur, name) }));
  }

  /** recovering -> held. `serverLowerBound` is a fence time already >= deadline (commit times only grow). */
  async finishRecovery(serverLowerBound: number): Promise<void> {
    let bad: string | null = null;
    await this.fenced("recovering", (cur) => {
      const c = canFinishRecovery(cur, serverLowerBound);
      if (!c.ok) {
        bad = c.reason;
        return {};
      }
      return { next: recoveredToHeld(cur) };
    }, { then: () => void (bad ? undefined : (this.expect = "held")) });
    if (bad as string | null) throw new Error(`cannot finish recovery: ${bad}`);
  }

  async markVerifyFailed(cause: string): Promise<OpsLock> {
    const r = await this.fenced("held", (cur) => ({ next: toVerifyFailed(cur, cause), serverTimeFields: ["failure.at"] }), { then: () => void (this.expect = "verify_failed") });
    this.stopAutoRenew();
    return r.lock;
  }

  /** Settling step ③ start: write failure.checkStartedAt = commit time; returns it with grantExpiresAt. */
  async markCheckStarted(): Promise<{ checkStartedAt: number; lock: OpsLock }> {
    let bad: string | null = null;
    const r = await this.fenced("verify_failed", (cur) => {
      const c = canMarkCheckStarted(cur);
      if (!c.ok) {
        bad = c.reason;
        return {};
      }
      return { serverTimeFields: ["failure.checkStartedAt"] };
    });
    if (bad as string | null) throw new Error(bad as unknown as string);
    return { checkStartedAt: r.commitTime, lock: { ...r.lock, failure: { ...r.lock.failure!, checkStartedAt: r.commitTime } } };
  }

  async settle(): Promise<void> {
    let bad: string | null = null;
    await this.fenced("verify_failed", (cur) => {
      const c = canSettle(cur);
      if (!c.ok) {
        bad = c.reason;
        return {};
      }
      return { next: settled(cur) };
    });
    if (bad as string | null) throw new Error(`cannot settle: ${bad}`);
  }

  /** The only writer of settings/liveRelease (deploy.sh), inside a fence. */
  async writeLiveRelease(live: LiveRelease): Promise<void> {
    await this.fenced(
      "held",
      () => ({
        // writtenAt gets only the REQUEST_TIME transform (no value in the same write).
        extra: (tx) => tx.set(LIVE_RELEASE_PATH, { ...live, writtenBy: this.owner }, { serverTimeFields: ["writtenAt"] }),
      }),
      { precheckSkew: true },
    );
  }

  /** open-remember-device: rememberDevice = "on" (and rememberDeviceOpenedAt the first time), inside a fence. */
  async writeSwitchOn(): Promise<{ firstOpen: boolean }> {
    let firstOpen = false;
    await this.fenced("held", () => ({
      extra: async (tx) => {
        const f = await tx.get(FEATURES_PATH);
        firstOpen = !f?.rememberDeviceOpenedAt;
        const opts = { serverTimeFields: firstOpen ? ["rememberDeviceOpenedAt"] : [] };
        // Only these two fields change; the other switches of settings/features are left untouched.
        if (f) tx.update(FEATURES_PATH, { rememberDevice: "on" }, opts);
        else tx.set(FEATURES_PATH, { rememberDevice: "on" }, opts);
      },
    }), { precheckSkew: true });
    return { firstOpen };
  }

  /**
   * Normal end: delete the lock doc (only from held, by its owner). A lock that carries a failure record is never
   * deleted here: only scripts/deploy.sh may take over a failure (its recovery clears the record first).
   */
  async release(): Promise<void> {
    this.stopAutoRenew();
    let refused = false;
    await this.fenced(
      "held",
      (cur) => {
        if (cur.failure) {
          refused = true;
          return {};
        }
        return { next: "delete" };
      },
      { then: () => void (this.finished = !refused) },
    );
    if (refused) throw new Error("the ops lock carries a failure record; not deleting it (only scripts/deploy.sh may take over)");
  }
}
