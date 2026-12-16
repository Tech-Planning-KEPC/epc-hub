import assert from "node:assert/strict";
import { test } from "node:test";
import { assertNoValueForTransform } from "../lib/firestore.ts";
import { decodeLock, encodeLock, LOCK_PATH, LockBusy, LostOwnership, OpsSession, randomOwner, withoutPaths } from "../lib/lockStore.ts";
import { MINUTE } from "../lib/time.ts";
import { releaseLock } from "../ops-lock.ts";
import { FakeClock, FakeFirestore } from "./fakes.ts";

const setup = () => {
  const clock = new FakeClock();
  const fs = new FakeFirestore("p-prod", clock);
  const mk = (command: "deploy" | "open-remember-device" = "deploy") => new OpsSession({ fs, clock, owner: randomOwner(), command });
  return { clock, fs, mk };
};

test("owner random has at least 64 bits", () => {
  const o = randomOwner();
  assert.match(o, /^[0-9a-f]{32}$/);
  assert.notEqual(o, randomOwner());
});

test("acquire, renew at the fence, release", async () => {
  const { clock, fs, mk } = setup();
  const s = mk();
  await s.acquire();
  assert.equal(decodeLock(await fs.get(LOCK_PATH))!.state, "held");
  await assert.rejects(mk().acquire(), LockBusy);
  clock.t += 25 * MINUTE;
  const fence = await s.fence(10 * MINUTE); // < 10 min left -> renewed
  const l = decodeLock(await fs.get(LOCK_PATH))!;
  assert.ok(l.leaseUntil - fence >= 10 * MINUTE);
  await s.release();
  assert.equal(await fs.get(LOCK_PATH), null);
});

test("a fence after the lease ended loses ownership and writes nothing", async () => {
  const { clock, fs, mk } = setup();
  const s = mk();
  await s.acquire();
  clock.t += 31 * MINUTE;
  const before = structuredClone(fs.docs.get(LOCK_PATH));
  await assert.rejects(s.fence(), LostOwnership);
  assert.deepEqual(fs.docs.get(LOCK_PATH), before);
  await assert.rejects(s.writeGrant(clock.now()), LostOwnership);
  await assert.rejects(s.writeLiveRelease({ commit: "c", sourceTreeSha256: "t", revisions: {}, rulesRelease: { ruleset: "r", updateTime: "u" } }), LostOwnership);
  assert.equal(await fs.get("settings/liveRelease"), null);
});

test("a fence committed with a lease that ran out during the transaction is lost", async () => {
  const { clock, fs, mk } = setup();
  const s = mk();
  await s.acquire();
  clock.t += 29 * MINUTE; // local est. 29m35s < 30m lease: passes the in-tx check
  fs.serverSkewMs = 0;
  fs.beforeCommit = () => {
    clock.t += 2 * MINUTE; // the commit lands after leaseUntil
  };
  await assert.rejects(s.fence(), LostOwnership);
});

test("another owner taking the lock makes every later write fail", async () => {
  const { clock, fs, mk } = setup();
  const s = mk();
  await s.acquire();
  clock.t += 31 * MINUTE;
  const t = mk();
  const got = await t.acquire();
  assert.equal(got.state, "recovering");
  assert.equal(got.lock.deadline, decodeLock(await fs.get(LOCK_PATH))!.deadline);
  await assert.rejects(s.renew(), LostOwnership);
});

test("clock skew over 30 s refuses to continue", async () => {
  const { fs, mk } = setup();
  fs.serverSkewMs = 31_000;
  await assert.rejects(mk().acquire(), /clock skew/);
  fs.serverSkewMs = 10 * MINUTE; // design H: deploy machine 10 min late
  await assert.rejects(mk().acquire(), /clock skew/);
});

test("freshFence fences again only after 60 s", async () => {
  const { clock, fs, mk } = setup();
  const s = mk();
  await s.acquire();
  const n = fs.commits;
  await s.freshFence();
  assert.equal(fs.commits, n);
  clock.t += 61_000;
  await s.freshFence();
  assert.equal(fs.commits, n + 1);
});

test("verify_failed keeps leaseUntil, records failure.at; settling needs checkStartedAt >= grantExpiresAt", async () => {
  const { clock, fs, mk } = setup();
  const s = mk();
  await s.acquire();
  const fence = await s.fence(10 * MINUTE);
  await s.writeGrant(fence + 18 * MINUTE);
  const lease = decodeLock(await fs.get(LOCK_PATH))!.leaseUntil;
  await s.markVerifyFailed("boom");
  let l = decodeLock(await fs.get(LOCK_PATH))!;
  assert.equal(l.state, "verify_failed");
  assert.equal(l.leaseUntil, lease);
  assert.equal(l.failure!.settled, false);
  assert.equal(l.failure!.at, clock.now());
  // too early: checkStartedAt < grantExpiresAt -> cannot settle
  await s.markCheckStarted();
  await assert.rejects(s.settle(), /checkStartedAt < grantExpiresAt/);
  clock.t = fence + 18 * MINUTE;
  const { checkStartedAt } = await s.markCheckStarted();
  assert.equal(checkStartedAt, fence + 18 * MINUTE);
  await s.settle();
  l = decodeLock(await fs.get(LOCK_PATH))!;
  assert.equal(l.failure!.settled, true);
  assert.equal(l.failure!.checkStartedAt, fence + 18 * MINUTE);
  // other commands stay blocked, deploy takes over at once
  await assert.rejects(mk("open-remember-device").acquire(), LockBusy);
  assert.equal((await mk("deploy").acquire()).state, "held");
});

test("ops-lock release turns the lock into an ownerless recovering lock, never frees it", async () => {
  const { clock, fs, mk } = setup();
  const s = mk();
  await s.acquire();
  const lease = decodeLock(await fs.get(LOCK_PATH))!.leaseUntil;
  assert.equal((await releaseLock(fs, "wrong")).ok, false);
  const r = await releaseLock(fs, s.owner);
  assert.ok(r.ok);
  const l = decodeLock(await fs.get(LOCK_PATH))!;
  assert.equal(l.state, "recovering");
  assert.equal(l.owner, "");
  assert.equal(l.deadline, lease + 15 * MINUTE);
  await assert.rejects(s.fence(), LostOwnership);
  const t = mk();
  assert.equal((await t.acquire()).state, "recovering");
  await assert.rejects(t.finishRecovery(clock.now()), /not reached/);
});

test("switch write touches only rememberDevice and the first-open time", async () => {
  const { fs, mk } = setup();
  fs.docs.set("settings/features", { txnMatch: "off", rememberDevice: "off" });
  const s = mk("open-remember-device");
  await s.acquire();
  assert.deepEqual(await s.writeSwitchOn(), { firstOpen: true });
  const f = (await fs.get("settings/features"))!;
  assert.equal(f.txnMatch, "off");
  assert.equal(f.rememberDevice, "on");
  assert.ok(f.rememberDeviceOpenedAt instanceof Date);
  assert.deepEqual(await s.writeSwitchOn(), { firstOpen: false });
});

test("lock codec round-trips", () => {
  const l = { owner: "o", command: "deploy", leaseUntil: 5, state: "verify_failed" as const, operations: ["x"], deadline: null, grantExpiresAt: 7, failure: { cause: "c", at: 1, settled: true, checkStartedAt: 8 } };
  assert.deepEqual(decodeLock(encodeLock(l)), l);
});

test("L1: release never deletes a lock that holds a failure record", async () => {
  const { fs, mk } = setup();
  const s = mk("open-remember-device");
  await s.acquire();
  const cur = decodeLock(fs.docs.get(LOCK_PATH)!)!;
  fs.docs.set(LOCK_PATH, encodeLock({ ...cur, failure: { cause: "boom", at: 1, settled: false, checkStartedAt: null } }));
  await assert.rejects(s.release(), /failure record/);
  assert.equal(decodeLock(fs.docs.get(LOCK_PATH)!)!.failure!.cause, "boom");
});

test("L2: a renewal racing a state change neither loses ownership nor extends verify_failed", async () => {
  const { fs, mk } = setup();
  const s = mk();
  await s.acquire();
  const lease = decodeLock(fs.docs.get(LOCK_PATH)!)!.leaseUntil;
  await Promise.all([s.markVerifyFailed("boom"), s.renew()]);
  assert.equal(s.lost, false);
  const l = decodeLock(fs.docs.get(LOCK_PATH)!)!;
  assert.equal(l.state, "verify_failed");
  assert.equal(l.leaseUntil, lease, "verify_failed keeps leaseUntil");
  // renew started first, the transition right after: both succeed in order
  const t = mk();
  fs.docs.delete(LOCK_PATH);
  await t.acquire();
  await Promise.all([t.renew(), t.release()]);
  assert.equal(t.lost, false);
  assert.equal(fs.docs.get(LOCK_PATH), undefined);
  await t.renew(); // a tick after release does nothing
  assert.equal(t.lost, false);
});

test("L3: skew is checked against local time both before and after the transaction", async () => {
  const { clock, fs, mk } = setup();
  const s = mk();
  await s.acquire();
  // the transaction takes 45 s: local-after matches the server, local-before is 45 s off
  fs.beforeCommit = () => {
    clock.t += 45_000;
  };
  await assert.rejects(s.fence(), /clock skew/);
});

test("L3: a skewed clock is caught by the pre-check before the lock or liveRelease is written", async () => {
  const { fs, mk } = setup();
  fs.serverSkewMs = 31_000;
  await assert.rejects(mk().acquire(), /clock skew/);
  assert.equal(fs.docs.get(LOCK_PATH), undefined, "lock never written");
  fs.serverSkewMs = 0;
  const s = mk();
  await s.acquire();
  fs.serverSkewMs = 31_000;
  await assert.rejects(s.writeLiveRelease({ commit: "c", sourceTreeSha256: "t", revisions: {}, rulesRelease: { ruleset: "r", updateTime: "u" } }), /clock skew/);
  assert.equal(await fs.get("settings/liveRelease"), null);
});

test("server-time fields are sent only as transforms, never with a value in the same write", async () => {
  assert.throws(() => assertNoValueForTransform({ a: null }, ["a"]), /both written/);
  assert.throws(() => assertNoValueForTransform({ failure: { at: null } }, ["failure.at"]), /both written/);
  assert.doesNotThrow(() => assertNoValueForTransform({ failure: { cause: "x" } }, ["failure.at", "lastFenceAt"]));
  assert.deepEqual(withoutPaths({ a: 1, failure: { at: null, cause: "x" } }, ["failure.at", "lastFenceAt"]), { a: 1, failure: { cause: "x" } });
  // the fake enforces the same rule, so these writes would throw if they still carried null + transform
  const { fs, mk } = setup();
  const s = mk();
  await s.acquire();
  await s.markVerifyFailed("boom");
  assert.ok(decodeLock(fs.docs.get(LOCK_PATH)!)!.failure!.at! > 0);
});
