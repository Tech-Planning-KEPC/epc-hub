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
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(o: SessionOpts) {
    this.fs = o.fs;
    this.clock = o.clock;
    this.owner = o.owner;
    this.command = o.command;
    this.log = o.log ?? (() => undefined);
  }

  async readLock(): Promise<OpsLock | null> {
    return decodeLock(await this.fs.get(LOCK_PATH));
  }

  /** Take the lock (held) or become the recovering owner. Throws LockBusy. */
  async acquire(): Promise<{ state: "held" | "recovering"; lock: OpsLock }> {
    const me: Me = { owner: this.owner, command: this.command };
    const local = this.clock.now();
    const { result, commitTime } = await this.fs.runTransaction(async (tx) => {
      const cur = decodeLock(await tx.get(LOCK_PATH));
      // Server time is unknown before commit: judge expiry with local time minus the allowed skew (conservative:
      // a lease is treated as still valid for up to 30 s longer than the server would).
      const d = decideAcquire(cur, local - MAX_CLOCK_SKEW_MS, me);
      if (d.kind === "busy") return d;
      tx.set(LOCK_PATH, { ...encodeLock(d.next), lastFenceAt: null }, { serverTimeFields: ["lastFenceAt"] });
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

  private afterCommit(commitTime: number, localBefore: number) {
    const localAfter = this.clock.now();
    if (!skewOk(commitTime, localAfter) && !skewOk(commitTime, localBefore)) {
      throw new Error(`clock skew: server ${new Date(commitTime).toISOString()} vs local ${new Date(localAfter).toISOString()} (> 30 s)`);
    }
    this.lastFence = { server: commitTime, local: localAfter };
  }

  /** Generic fenced transaction. */
  private async fenced(expect: LockStateName, mutate: (cur: OpsLock) => Mutation): Promise<{ lock: OpsLock; commitTime: number }> {
    if (this.lost) throw new LostOwnership("ownership already lost");
    const local = this.clock.now();
    let leaseUntilRead = 0;
    let after: OpsLock | null = null;
    let outcome: { ok: true } | { ok: false; reason: string } = { ok: true };
    const { commitTime } = await this.fs.runTransaction(async (tx) => {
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
        tx.set(LOCK_PATH, { ...encodeLock(next), lastFenceAt: null }, { serverTimeFields: ["lastFenceAt", ...(m.serverTimeFields ?? [])] });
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
    return { lock: (after ?? (null as unknown)) as OpsLock, commitTime };
  }

  /**
   * Fence: confirm ownership; renew first when less than `minRemaining` is left. Returns the fence time (server).
   */
  async fence(minRemaining = 0): Promise<number> {
    const renewIfShort = (cur: OpsLock): Mutation =>
      needsRenewal(cur, this.clock.now() + MAX_CLOCK_SKEW_MS, minRemaining) ? { next: renewed(cur, this.clock.now()) } : {};
    let r = await this.fenced(this.expect, renewIfShort);
    // Renewal uses the local clock; confirm the lease really has minRemaining at the server fence time.
    if (minRemaining > 0 && this.expect !== "verify_failed" && r.lock.leaseUntil - r.commitTime < minRemaining) {
      r = await this.fenced(this.expect, (cur) => ({ next: renewed(cur, this.clock.now()) }));
      if (r.lock.leaseUntil - r.commitTime < minRemaining) throw new Error("could not get the required lease time at the fence");
    }
    return r.commitTime;
  }

  /** Fence again when the last fence is older than 60 s (local elapsed). Returns the latest fence time. */
  async freshFence(minRemaining = 0): Promise<number> {
    if (!this.lastFence || this.clock.now() - this.lastFence.local > REFENCE_AFTER_MS) return this.fence(minRemaining);
    return this.lastFence.server;
  }

  async renew(): Promise<void> {
    await this.fenced(this.expect, (cur) => ({ next: renewed(cur, this.clock.now()) }));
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
    return (await this.fenced(this.expect, (cur) => ({ next: withGrant(cur, planned) }))).lock;
  }

  async recordOperation(name: string): Promise<void> {
    await this.fenced(this.expect, (cur) => ({ next: withOperation(cur, name) }));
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
    });
    if (bad as string | null) throw new Error(`cannot finish recovery: ${bad}`);
    this.expect = "held";
  }

  async markVerifyFailed(cause: string): Promise<OpsLock> {
    const r = await this.fenced("held", (cur) => ({ next: toVerifyFailed(cur, cause), serverTimeFields: ["failure.at"] }));
    this.expect = "verify_failed";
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
    await this.fenced("held", () => ({
      extra: (tx) => tx.set(LIVE_RELEASE_PATH, { ...live, writtenAt: null, writtenBy: this.owner }, { serverTimeFields: ["writtenAt"] }),
    }));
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
    }));
    return { firstOpen };
  }

  /** Normal end: delete the lock doc (only from held, by its owner). */
  async release(): Promise<void> {
    this.stopAutoRenew();
    await this.fenced("held", () => ({ next: "delete" }));
  }
}
