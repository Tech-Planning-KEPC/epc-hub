import assert from "node:assert/strict";
import { test } from "node:test";
import { liveCheck } from "../lib/liveCheck.ts";
import { encodeLock, LIVE_RELEASE_PATH, LOCK_PATH, OpsSession, randomOwner } from "../lib/lockStore.ts";
import { openRememberDevice } from "../lib/openSwitch.ts";
import { externalChecks, recoverToHeld } from "../lib/recovery.ts";
import { DEV_MARKER, devRulesTransform, sha256Text } from "../lib/rulesSource.ts";
import { verifySessionJudgment } from "../lib/sessionJudgment.ts";
import { MINUTE } from "../lib/time.ts";
import { zipTreeSha256 } from "../lib/treeHash.ts";
import type { Probes } from "../lib/judgmentVectors.ts";
import { BUNDLE_FILES, FakeClock, FakeGcp, makeZip } from "./fakes.ts";

const FNS = ["approve", "getMyAccount", "nightlySweep"];
const STAFF = ["approve", "getMyAccount"];
const PROD_RULES = `rules_version = '2'; sessionAlive() ${DEV_MARKER}`;
const COMMIT = "a".repeat(40);
const TREE = zipTreeSha256(makeZip(BUNDLE_FILES)).sha256;
const RECORD = { sourceTreeSha256: TREE, devRulesSha256: sha256Text(PROD_RULES), prodRulesSha256: sha256Text(PROD_RULES), excludedFiles: [] };

function prod() {
  const clock = new FakeClock();
  const gcp = new FakeGcp(clock, { project: "p-prod", functions: FNS, rulesSource: PROD_RULES });
  const fs = gcp.firestore("p-prod");
  const revisions = Object.fromEntries(FNS.map((f) => [f, gcp.fns.get(f)!.serviceConfig!.revision!]));
  const live = { commit: COMMIT, sourceTreeSha256: TREE, revisions, rulesRelease: { ruleset: gcp.release.rulesetName, updateTime: gcp.release.updateTime } };
  return { clock, gcp, fs, live };
}

const openPlan = { project: "p-prod", region: "us-west1", commit: COMMIT, record: RECORD, staff: STAFF, others: FNS, devSkipLive: false };

// ---------- verify-live-judgment (read-only) ----------
test("live check passes on the verified release and writes nothing", async () => {
  const w = prod();
  const r = await liveCheck({ gcp: w.gcp, project: "p-prod", region: "us-west1", commit: COMMIT, record: RECORD, staff: STAFF, others: FNS, floor: 1, mode: "liveRelease", liveRelease: w.live });
  assert.deepEqual(r.problems, []);
  assert.equal(w.fs.commits, 0);
  const d = await liveCheck({ gcp: w.gcp, project: "p-prod", region: "us-west1", commit: COMMIT, record: RECORD, staff: STAFF, others: FNS, floor: 1, mode: "download" });
  assert.deepEqual(d.problems, []);
});

test("live check finds other rules, old revisions with traffic, tags, low judgment version, missing entrypoints and running deploys", async () => {
  const w = prod();
  w.gcp.release.rulesetName = w.gcp.addRuleset(PROD_RULES + " ");
  const svc = w.gcp.services.get(w.gcp.fns.get("approve")!.serviceConfig!.service!)!;
  const cur = svc.trafficStatuses![0].revision!;
  svc.trafficStatuses = [{ revision: cur, percent: 90 }, { revision: "approve-old", percent: 10 }];
  const svc2 = w.gcp.services.get(w.gcp.fns.get("nightlySweep")!.serviceConfig!.service!)!;
  svc2.trafficStatuses!.push({ revision: "nightlysweep-old", percent: 0, tag: "preview" });
  w.gcp.deployRevision("getMyAccount", { version: 0 });
  w.gcp.fns.delete("nightlySweep");
  w.gcp.runOps.push({ name: "projects/p-prod/locations/us-west1/operations/x", done: false });
  w.gcp.revisions.set(`${svc.name}/revisions/approve-old`, { name: `${svc.name}/revisions/approve-old`, containers: [{ env: [] }] });
  const r = await liveCheck({ gcp: w.gcp, project: "p-prod", region: "us-west1", commit: COMMIT, record: RECORD, staff: STAFF, others: FNS, floor: 1, mode: "liveRelease", liveRelease: w.live });
  const all = r.problems.join("\n");
  assert.match(all, /rules: active ruleset/);
  assert.match(all, /approve-old still receives 10%/);
  assert.match(all, /approve-old has no SESSION_JUDGMENT_VERSION/);
  assert.match(all, /SESSION_JUDGMENT_VERSION=0 < floor 1/);
  assert.match(all, /nightlySweep: not deployed/);
  assert.match(all, /Cloud Run operations in progress/);
  assert.match(all, /liveRelease: getMyAccount: serving/);
});

test("download check finds a revision built from another tree", async () => {
  const w = prod();
  w.gcp.deployRevision("approve", { bundle: [...BUNDLE_FILES, { path: "lib/extra.js", content: "x" }] });
  const r = await liveCheck({ gcp: w.gcp, project: "p-prod", region: "us-west1", commit: COMMIT, record: RECORD, staff: STAFF, others: FNS, floor: 1, mode: "download" });
  assert.match(r.problems.join("\n"), /approve: source tree/);
});

// ---------- open-remember-device ----------
test("open-remember-device refuses without liveRelease (검증된 운영 릴리스 없음) and leaves the switch", async () => {
  const w = prod();
  const out = await openRememberDevice({ gcp: w.gcp, fs: w.fs, clock: w.clock, log: () => {} }, openPlan);
  assert.equal(out.kind, "refused");
  assert.equal(await w.fs.get("settings/features"), null);
  assert.equal(await w.fs.get(LOCK_PATH), null);
});

test("open-remember-device turns the switch on under the lock after the live check", async () => {
  const w = prod();
  w.fs.docs.set(LIVE_RELEASE_PATH, w.live);
  w.fs.docs.set("settings/features", { rememberDevice: "off", txnMatch: "on" });
  const out = await openRememberDevice({ gcp: w.gcp, fs: w.fs, clock: w.clock, log: () => {} }, openPlan);
  assert.deepEqual(out, { kind: "ok", firstOpen: true });
  const f = (await w.fs.get("settings/features"))!;
  assert.equal(f.rememberDevice, "on");
  assert.ok(f.rememberDeviceOpenedAt instanceof Date);
  assert.equal(f.txnMatch, "on");
  assert.equal(await w.fs.get(LOCK_PATH), null);
});

test("open-remember-device refuses when serving differs from liveRelease, and is blocked by verify_failed", async () => {
  const w = prod();
  w.fs.docs.set(LIVE_RELEASE_PATH, w.live);
  w.gcp.deployRevision("approve");
  assert.equal((await openRememberDevice({ gcp: w.gcp, fs: w.fs, clock: w.clock, log: () => {} }, openPlan)).kind, "refused");
  w.fs.docs.set(LOCK_PATH, encodeLock({ owner: "1".repeat(32), command: "deploy", leaseUntil: 0, state: "verify_failed", operations: [], deadline: null, grantExpiresAt: null, failure: { cause: "x", at: 0, settled: true, checkStartedAt: 0 } }));
  assert.equal((await openRememberDevice({ gcp: w.gcp, fs: w.fs, clock: w.clock, log: () => {} }, openPlan)).kind, "busy");
  assert.equal((await w.fs.get("settings/features"))?.rememberDevice, undefined);
});

test("a command whose lease ran out cannot write the switch", async () => {
  const w = prod();
  const s = new OpsSession({ fs: w.fs, clock: w.clock, owner: randomOwner(), command: "open-remember-device" });
  await s.acquire();
  w.clock.t += 31 * MINUTE;
  await assert.rejects(s.writeSwitchOn());
  assert.equal(await w.fs.get("settings/features"), null);
});

// ---------- recovering ----------
test("recovering does not finish before the deadline, nor while the rules release keeps changing", async () => {
  const w = prod();
  const lease = w.clock.now() - MINUTE;
  w.fs.docs.set(LOCK_PATH, encodeLock({ owner: "0".repeat(32), command: "deploy", leaseUntil: lease, state: "held", operations: [], deadline: null, grantExpiresAt: null, failure: null }));
  // someone keeps changing rules until 40 minutes from now
  const stopAt = w.clock.now() + 40 * MINUTE;
  w.clock.onSleep.push((now) => {
    if (now < stopAt) w.gcp.release = { ...w.gcp.release, updateTime: new Date(now).toISOString() };
  });
  const s = new OpsSession({ fs: w.fs, clock: w.clock, owner: randomOwner(), command: "deploy" });
  assert.equal((await s.acquire()).state, "recovering");
  await recoverToHeld(s, { gcp: w.gcp, clock: w.clock, project: "p-prod", region: "us-west1", functions: FNS, log: () => {} }, 3 * 60 * MINUTE);
  assert.ok(w.clock.now() >= stopAt, "waited until the release was stable");
  assert.ok(w.clock.now() >= lease + 15 * MINUTE);
  await s.fence(); // now held
  assert.equal(s.expect, "held");
});

test("external checks fail on an unfinished project operation", async () => {
  const w = prod();
  w.gcp.cfOps.push({ name: "projects/p-prod/locations/us-west1/operations/q", done: false });
  const r = await externalChecks({ gcp: w.gcp, clock: w.clock, project: "p-prod", region: "us-west1", functions: FNS, log: () => {} }, []);
  assert.equal(r.ok, false);
});

// ---------- verify-session-judgment ----------
function dev(o: { devRules?: string } = {}) {
  const clock = new FakeClock();
  const gcp = new FakeGcp(clock, { project: "p-dev", functions: FNS, rulesSource: o.devRules ?? devRulesTransform(PROD_RULES) });
  const probes: Probes = {
    now: () => clock.now(),
    signIn: async () => ({ idToken: "t", authTime: Math.floor(clock.now() / 1000) - 60 }),
    snapshot: async () => ({}),
    apply: async () => {},
    probeRules: async () => "allow",
    probeServer: async () => ({ verdict: "allow" }),
  };
  const input = {
    gcp,
    devProject: "p-dev",
    isDev: (p: string) => p === "p-dev",
    region: "us-west1",
    commit: COMMIT,
    prodSrc: PROD_RULES,
    staff: STAFF,
    all: FNS,
    version: 1,
    localTree: null,
    probes,
    accounts: [],
    write: true,
  };
  return { clock, gcp, input };
}

test("verify-session-judgment refuses a project that is not a dev project", async () => {
  const w = dev();
  await assert.rejects(verifySessionJudgment({ ...w.input, devProject: "p-prod" }), /not a listed dev project/);
});

test("verify-session-judgment refuses rules that are not this commit's source or its fixed transform", async () => {
  const w = dev({ devRules: PROD_RULES + "// other branch" });
  const r = await verifySessionJudgment(w.input);
  assert.equal(r.ok, false);
  assert.equal(r.written, false);
  assert.equal(await w.gcp.firestore("p-dev").get(`verifiedReleases/${COMMIT}`), null);
});

test("verify-session-judgment does not record when the dev rules release changed during the run", async () => {
  const w = dev();
  w.input.probes.probeRules = async () => {
    w.gcp.release = { ...w.gcp.release, updateTime: new Date(w.clock.now() + 1).toISOString() };
    return "allow";
  };
  // a matching vector setup needs a staff account; use a probe that agrees with C for every vector
  w.input.accounts = [{ label: "s", uid: "u", accountId: "A", accountType: "staff", password: "x" }] as any;
  const r = await verifySessionJudgment(w.input);
  assert.match(r.problems.join("\n"), /dev rules release changed during the run/);
  assert.equal(r.written, false);
});

test("verify-session-judgment writes verifiedReleases/{commit} with both rule hashes and the deployed tree hash", async () => {
  const w = dev();
  // probes that apply C exactly (staff account only)
  let fields: any = {};
  const authTime = Math.floor(w.clock.now() / 1000) - 60;
  const verdict = () => {
    const t = authTime;
    if (fields.sessionsEndedAt && t * 1000 <= fields.sessionsEndedAt.getTime() + 2000) return { v: "deny" as const, code: "session_released" };
    const m = fields.rememberUntil ?? {};
    if (String(t) in m) return w.clock.now() < m[String(t)].getTime() ? { v: "allow" as const } : { v: "deny" as const, code: "session_released" };
    return w.clock.now() < (t + 30 * 86400) * 1000 ? { v: "allow" as const } : { v: "deny" as const, code: "session_expired" };
  };
  Object.assign(w.input.probes, {
    signIn: async () => ({ idToken: "t", authTime }),
    snapshot: async () => ({}),
    apply: async (_u: string, f: any) => void (fields = f),
    probeRules: async () => verdict().v,
    probeServer: async () => ({ verdict: verdict().v, code: verdict().code }),
  });
  w.input.accounts = [{ label: "s", uid: "u", accountId: "A", accountType: "staff", password: "x" }] as any;
  const r = await verifySessionJudgment(w.input);
  assert.equal(r.ok, true, r.problems.join("\n"));
  const rec = (await w.gcp.firestore("p-dev").get(`verifiedReleases/${COMMIT}`))!;
  assert.equal(rec.sourceTreeSha256, TREE);
  assert.equal(rec.prodRulesSha256, sha256Text(PROD_RULES));
  assert.equal(rec.devRulesSha256, sha256Text(devRulesTransform(PROD_RULES)));
  assert.ok(rec.verifiedAt instanceof Date);
});

test("L1: open-remember-device cannot clear a verify_failed incident left recovering by a dead deploy", async () => {
  const w = prod();
  w.fs.docs.set(LIVE_RELEASE_PATH, w.live);
  // a deploy took over verify_failed (-> recovering, failure kept) and then died; its lease is over
  const failure = { cause: "post-deploy verification failed", at: w.clock.now() - 60 * MINUTE, settled: false, checkStartedAt: null };
  const lock = { owner: "2".repeat(32), command: "deploy", leaseUntil: w.clock.now() - 20 * MINUTE, state: "recovering" as const, operations: [], deadline: w.clock.now() - MINUTE, grantExpiresAt: null, failure };
  w.fs.docs.set(LOCK_PATH, encodeLock(lock));
  const out = await openRememberDevice({ gcp: w.gcp, fs: w.fs, clock: w.clock, log: () => {} }, openPlan);
  assert.equal(out.kind, "busy");
  const after = (await w.fs.get(LOCK_PATH))!;
  assert.equal(after.failure.cause, failure.cause, "failure record kept");
  assert.equal(after.state, "recovering");
  assert.equal((await w.fs.get("settings/features"))?.rememberDevice, undefined);
});
