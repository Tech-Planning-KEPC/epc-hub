import assert from "node:assert/strict";
import { test } from "node:test";
import { canSettle, checkFence, decideAcquire, manualRelease, settledTakeoverAllowed, withGrant, type OpsLock } from "../lib/lock.ts";
import { effectiveGrantExpiresAt, grantWritable, MINUTE, recoverDeadline, rulesTokenUsable, skewOk } from "../lib/time.ts";

const T = Date.parse("2026-12-15T00:00:00Z");
const base = (o: Partial<OpsLock> = {}): OpsLock => ({
  owner: "a".repeat(32),
  command: "deploy",
  leaseUntil: T + 30 * MINUTE,
  state: "held",
  operations: [],
  deadline: null,
  grantExpiresAt: null,
  failure: null,
  ...o,
});
const me = { owner: "b".repeat(32), command: "deploy" as const };

test("free lock is taken with a 30-minute lease", () => {
  const d = decideAcquire(null, T, me);
  assert.equal(d.kind, "take");
  if (d.kind === "take") {
    assert.equal(d.next.leaseUntil, T + 30 * MINUTE);
    assert.equal(d.next.state, "held");
  }
});

test("a valid held lock is busy; an expired one goes to recovering with leaseUntil + 15 min", () => {
  assert.equal(decideAcquire(base(), T, me).kind, "busy");
  const lease = T - MINUTE;
  const d = decideAcquire(base({ leaseUntil: lease, grantExpiresAt: lease - 2 * MINUTE, operations: ["op1"] }), T, me);
  assert.equal(d.kind, "recover");
  if (d.kind === "recover") {
    assert.equal(d.next.state, "recovering");
    assert.equal(d.next.owner, me.owner);
    assert.equal(d.next.deadline, lease + 15 * MINUTE);
    assert.deepEqual(d.next.operations, ["op1"]);
  }
});

test("verify_failed blocks every command except deploy", () => {
  const vf = base({ state: "verify_failed", failure: { cause: "x", at: T, settled: true, checkStartedAt: T } });
  assert.equal(decideAcquire(vf, T, { owner: me.owner, command: "open-remember-device" }).kind, "busy");
});

test("verify_failed settled with checkStartedAt >= grantExpiresAt is taken over at once", () => {
  const g = T - 5 * MINUTE;
  const vf = base({ state: "verify_failed", leaseUntil: T - 20 * MINUTE, grantExpiresAt: g, failure: { cause: "x", at: T, settled: true, checkStartedAt: g } });
  assert.equal(settledTakeoverAllowed(vf), true);
  assert.equal(decideAcquire(vf, T, me).kind, "take");
});

test("verify_failed settled but checkStartedAt < grantExpiresAt counts as unsettled", () => {
  const g = T - 5 * MINUTE;
  const vf = base({ state: "verify_failed", leaseUntil: T - 20 * MINUTE, grantExpiresAt: g, failure: { cause: "x", at: T, settled: true, checkStartedAt: g - 1 } });
  assert.equal(settledTakeoverAllowed(vf), false);
  const d = decideAcquire(vf, T, me);
  assert.equal(d.kind, "recover");
});

test("unsettled verify_failed: deadline = max(grantExpiresAt, leaseUntil + 8) + 7", () => {
  const lease = T - 10 * MINUTE;
  const late = lease + 12 * MINUTE; // an old record with a later grant
  const d = decideAcquire(base({ state: "verify_failed", leaseUntil: lease, grantExpiresAt: late, failure: { cause: "x", at: T, settled: false, checkStartedAt: null } }), T, me);
  assert.equal(d.kind, "recover");
  if (d.kind === "recover") assert.equal(d.next.deadline, late + 7 * MINUTE);
  const d2 = decideAcquire(base({ state: "verify_failed", leaseUntil: lease, grantExpiresAt: null, failure: null }), T, me);
  if (d2.kind === "recover") assert.equal(d2.next.deadline, lease + 15 * MINUTE);
  else assert.fail("expected recover");
});

test("missing grantExpiresAt counts as leaseUntil + 8 min", () => {
  assert.equal(effectiveGrantExpiresAt({ grantExpiresAt: null, leaseUntil: T }), T + 8 * MINUTE);
  assert.equal(recoverDeadline({ grantExpiresAt: null, leaseUntil: T }), T + 15 * MINUTE);
  const vf = base({ state: "verify_failed", leaseUntil: T, grantExpiresAt: null, failure: { cause: "x", at: T, settled: true, checkStartedAt: T + 8 * MINUTE - 1 } });
  assert.equal(canSettle(vf).ok, false);
  assert.equal(settledTakeoverAllowed(vf), false);
});

test("recovering with a live owner is busy; a released one is taken for recovery keeping the later deadline", () => {
  assert.equal(decideAcquire(base({ state: "recovering", deadline: T + MINUTE }), T, me).kind, "busy");
  const rel = manualRelease(base({ leaseUntil: T + 5 * MINUTE }), "a".repeat(32));
  assert.ok(rel.ok);
  if (!rel.ok) return;
  assert.equal(rel.next.state, "recovering");
  assert.equal(rel.next.owner, "");
  assert.equal(rel.next.deadline, T + 20 * MINUTE);
  const d = decideAcquire(rel.next, T, me);
  assert.equal(d.kind, "recover");
  if (d.kind === "recover") assert.equal(d.next.deadline, T + 20 * MINUTE);
});

test("manual release needs the exact owner", () => {
  assert.equal(manualRelease(base(), "").ok, false);
  assert.equal(manualRelease(base(), "zzz").ok, false);
  assert.equal(manualRelease(null, "x").ok, false);
});

test("fence checks owner, state and lease (verify_failed has no lease)", () => {
  const l = base();
  assert.equal(checkFence(l, l.owner, "held", T).ok, true);
  assert.equal(checkFence(l, "other", "held", T).ok, false);
  assert.equal(checkFence(l, l.owner, "recovering", T).ok, false);
  assert.equal(checkFence(l, l.owner, "held", l.leaseUntil).ok, false);
  const vf = base({ state: "verify_failed", leaseUntil: T - 99 * MINUTE });
  assert.equal(checkFence(vf, vf.owner, "verify_failed", T).ok, true);
});

test("grantExpiresAt only grows", () => {
  assert.equal(withGrant(base({ grantExpiresAt: T + 9 }), T + 5).grantExpiresAt, T + 9);
  assert.equal(withGrant(base({ grantExpiresAt: null }), T + 5).grantExpiresAt, T + 5);
});

test("grant writability and token bound", () => {
  const fence = T;
  const exp = fence + 18 * MINUTE;
  assert.equal(grantWritable(exp, fence, fence + 10 * MINUTE).ok, true);
  assert.equal(grantWritable(exp, exp - 2 * MINUTE + 1, fence + 10 * MINUTE).ok, false);
  assert.equal(grantWritable(exp, fence, fence + 9 * MINUTE).ok, false); // would outlive leaseUntil + 8
  assert.equal(rulesTokenUsable(fence + 18 * MINUTE, fence), true);
  assert.equal(rulesTokenUsable(fence + 18 * MINUTE + 1, fence), false);
  assert.equal(skewOk(T, T + 30_000), true);
  assert.equal(skewOk(T, T + 30_001), false);
});

test("L1: a recovering lock carrying a verify_failed failure is busy for open-remember-device; deploy recovers it", () => {
  const failure = { cause: "post-deploy verification failed", at: T - 40 * MINUTE, settled: false, checkStartedAt: null };
  const cur = base({ state: "recovering", owner: "", command: "released", leaseUntil: 0, deadline: T - MINUTE, failure });
  const d = decideAcquire(cur, T, { owner: me.owner, command: "open-remember-device" });
  assert.equal(d.kind, "busy");
  if (d.kind === "busy") assert.match(d.reason, /only scripts\/deploy\.sh/);
  assert.equal(decideAcquire({ ...cur, failure: { ...failure, settled: true } }, T, { owner: me.owner, command: "open-remember-device" }).kind, "busy");
  assert.equal(decideAcquire(cur, T, me).kind, "recover");
  // without a failure record the switch may recover an abandoned lock as before
  assert.equal(decideAcquire({ ...cur, failure: null }, T, { owner: me.owner, command: "open-remember-device" }).kind, "recover");
});
