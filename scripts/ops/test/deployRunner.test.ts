import assert from "node:assert/strict";
import { test } from "node:test";
import { parseExpiry, type Policy } from "../lib/iamPolicy.ts";
import { runLockedDeploy, type DeployPlan } from "../lib/deployRunner.ts";
import { decodeLock, encodeLock, LIVE_RELEASE_PATH, LOCK_PATH } from "../lib/lockStore.ts";
import { sha256Text } from "../lib/rulesSource.ts";
import { MINUTE } from "../lib/time.ts";
import { zipTreeSha256 } from "../lib/treeHash.ts";
import { BUNDLE_FILES, FakeCli, FakeClock, FakeGcp, makeZip } from "./fakes.ts";

const PROJECT = "p-prod";
const FNS = ["approve", "getMyAccount", "nightlySweep"];
const STAFF = ["approve", "getMyAccount"];
const RULES = "rules_version = '2'; // sessionAlive( /*DEV_ADMIN_MFA_OFF*/ new";
const COMMIT = "c".repeat(40);

function world(o: { rules?: string } = {}) {
  const clock = new FakeClock();
  const gcp = new FakeGcp(clock, { project: PROJECT, functions: FNS, rulesSource: "old rules" });
  const fs = gcp.firestore(PROJECT);
  const cli = new FakeCli(gcp);
  const logs: string[] = [];
  const plan: DeployPlan = {
    project: PROJECT,
    region: "us-west1",
    commit: COMMIT,
    rulesSource: o.rules ?? RULES,
    functions: [...FNS],
    liveFunctions: [...FNS],
    staff: STAFF,
    record: { sourceTreeSha256: zipTreeSha256(makeZip(BUNDLE_FILES)).sha256, devRulesSha256: sha256Text(RULES), prodRulesSha256: sha256Text(RULES), excludedFiles: [] },
    version: 1,
    actAs: ["epc-fn-runtime@p-prod.iam.gserviceaccount.com", "123456789012-compute@developer.gserviceaccount.com"],
    operatorEmail: "operator@example.com",
    isProd: true,
    repairLiveMismatch: false,
  };
  const deps = { gcp, fs, clock, log: (s: string) => void logs.push(s), makeCli: () => cli, operationWaitMs: 5 * MINUTE };
  return { clock, gcp, fs, cli, logs, plan, deps };
}

/** Every conditional binding the run wrote: expiry <= leaseUntil + 8 min at the time of writing. */
function watchGrants(w: ReturnType<typeof world>) {
  const seen: { expiry: number; leaseUntil: number; now: number }[] = [];
  w.gcp.onCall = (n) => {
    if (n !== "setProjectPolicy") return;
    const lock = decodeLock(w.fs.docs.get(LOCK_PATH) ?? null);
    queueMicrotask(() => {
      for (const b of (w.gcp.projectPolicy as Policy).bindings ?? []) {
        const e = parseExpiry(b.condition?.expression);
        if (e != null && lock) seen.push({ expiry: e, leaseUntil: lock.leaseUntil, now: w.clock.now() });
      }
    });
  };
  return seen;
}

const runAccounts = (g: FakeGcp) => [...g.accounts.values()].filter((a) => a.email.startsWith("deploy-"));
const runMembers = (p: Policy) => (p.bindings ?? []).flatMap((b) => b.members).filter((m) => m.includes("deploy-"));

test("prod happy path: rules then each function, liveRelease written, run account removed, lock freed", async () => {
  const w = world();
  const grants = watchGrants(w);
  const out = await runLockedDeploy(w.deps, w.plan);
  assert.equal(out.kind, "ok", w.logs.join("\n"));
  assert.deepEqual(w.cli.deployed, FNS);
  assert.equal(w.gcp.rulesets.get(w.gcp.release.rulesetName), RULES);
  const lr = (await w.fs.get(LIVE_RELEASE_PATH))!;
  assert.equal(lr.commit, COMMIT);
  assert.deepEqual(Object.keys(lr.revisions).sort(), FNS);
  for (const fn of FNS) assert.equal(lr.revisions[fn], w.gcp.fns.get(fn)!.serviceConfig!.revision);
  assert.equal(lr.rulesRelease.updateTime, w.gcp.release.updateTime);
  assert.equal(await w.fs.get(LOCK_PATH), null);
  assert.deepEqual(runAccounts(w.gcp), []);
  assert.deepEqual(runMembers(w.gcp.projectPolicy), []);
  assert.ok(w.cli.disposed);
  assert.ok(grants.length > 0);
  for (const g of grants) {
    assert.ok(g.expiry <= g.leaseUntil + 8 * MINUTE, "grant within leaseUntil + 8 min");
    assert.ok(g.expiry - g.now >= 2 * MINUTE, "no binding with under 2 minutes left");
  }
  // rules calls are made with the run account's token, never the operator's
  const i = w.gcp.calls.indexOf("createRuleset");
  assert.match(w.gcp.calls.slice(0, i).reverse().find((c) => c.startsWith("token:"))!, /^token:\d+$/);
});

test("the CLI exit code is ignored: the real state decides", async () => {
  const w = world();
  w.cli.exitCode = 1;
  assert.equal((await runLockedDeploy(w.deps, w.plan)).kind, "ok");
});

test("a lost releases.patch response is decided from releases.get and the source hash", async () => {
  const w = world();
  w.gcp.patchReleaseLosesResponse = true;
  const out = await runLockedDeploy(w.deps, w.plan);
  assert.equal(out.kind, "ok", w.logs.join("\n"));
  assert.ok(w.logs.some((l) => l.includes("deciding from releases.get")));
});

test("a rules token that outlives fence + 18 min is not used", async () => {
  const w = world();
  const orig = w.gcp.generateAccessToken.bind(w.gcp);
  w.gcp.generateAccessToken = async (id, life) => {
    const t = await orig(id, life);
    return life === 600 ? { ...t, expireTime: w.clock.now() + 19 * MINUTE } : t;
  };
  const out = await runLockedDeploy(w.deps, w.plan);
  assert.equal(out.kind, "verify_failed");
  assert.ok(!w.gcp.calls.includes("createRuleset"));
});

test("first prod deploy bootstraps only when liveRelease and rememberDeviceOpenedAt are both missing", async () => {
  const w = world();
  w.fs.docs.set("settings/features", { rememberDevice: "paused", rememberDeviceOpenedAt: new Date() });
  const out = await runLockedDeploy(w.deps, w.plan);
  assert.equal(out.kind, "refused");
  assert.equal(await w.fs.get(LOCK_PATH), null);
  assert.deepEqual(runAccounts(w.gcp), []);
  assert.ok(!w.gcp.calls.includes("createRuleset"));
});

test("a serving state that differs from liveRelease stops the deploy unless repairing", async () => {
  const w = world();
  w.fs.docs.set(LIVE_RELEASE_PATH, { commit: "x", sourceTreeSha256: "t", revisions: { approve: "nope" }, rulesRelease: { ruleset: w.gcp.release.rulesetName, updateTime: w.gcp.release.updateTime } });
  assert.equal((await runLockedDeploy(w.deps, w.plan)).kind, "refused");
  assert.equal(await w.fs.get(LOCK_PATH), null);
  assert.equal((await runLockedDeploy(w.deps, { ...w.plan, repairLiveMismatch: true })).kind, "ok");
});

test("a function without a new revision fails verification; the run settles (account gone, grant expired, checks)", async () => {
  const w = world();
  w.cli.behaviour = (fn) => (fn === "getMyAccount" ? "none" : "deploy");
  const out = await runLockedDeploy(w.deps, w.plan);
  assert.equal(out.kind, "verify_failed");
  if (out.kind !== "verify_failed") return;
  assert.equal(out.settled, true, w.logs.join("\n"));
  const l = decodeLock(w.fs.docs.get(LOCK_PATH)!)!;
  assert.equal(l.state, "verify_failed");
  assert.equal(l.failure!.settled, true);
  assert.ok(l.failure!.checkStartedAt! >= l.grantExpiresAt!);
  assert.deepEqual(runAccounts(w.gcp), []);
  assert.deepEqual(runMembers(w.gcp.projectPolicy), []);
  assert.equal(await w.fs.get(LIVE_RELEASE_PATH), null);
  assert.ok(!w.cli.deployed.includes("nightlySweep"), "stops at the failing target");
});

test("own run account vanishing mid-run gives verify_failed with settled: false", async () => {
  const w = world();
  w.cli.behaviour = () => {
    for (const a of runAccounts(w.gcp)) void w.gcp.deleteServiceAccount(PROJECT, a.uniqueId);
    return "deploy";
  };
  const out = await runLockedDeploy(w.deps, w.plan);
  assert.equal(out.kind, "verify_failed");
  if (out.kind === "verify_failed") assert.equal(out.settled, false);
  assert.equal(decodeLock(w.fs.docs.get(LOCK_PATH)!)!.failure!.settled, false);
});

test("an operation still running after the wait leaves the failure unsettled", async () => {
  const w = world();
  w.cli.behaviour = (fn) => (fn === "approve" ? "running" : "deploy");
  const out = await runLockedDeploy(w.deps, w.plan);
  assert.equal(out.kind, "verify_failed");
  if (out.kind === "verify_failed") assert.equal(out.settled, false);
  const l = decodeLock(w.fs.docs.get(LOCK_PATH)!)!;
  assert.ok(l.operations.some((o) => o.endsWith("op-run-approve")), "operation recorded under the fence");
});

test("losing the lock mid-run writes nothing (no liveRelease, no verify_failed, no cleanup of the new owner)", async () => {
  const w = world();
  const thief = "f".repeat(32);
  w.cli.behaviour = () => {
    const cur = decodeLock(w.fs.docs.get(LOCK_PATH)!)!;
    w.fs.docs.set(LOCK_PATH, encodeLock({ ...cur, owner: thief, state: "recovering", deadline: w.clock.now() }));
    return "deploy";
  };
  const out = await runLockedDeploy(w.deps, w.plan);
  assert.equal(out.kind, "lost");
  const l = decodeLock(w.fs.docs.get(LOCK_PATH)!)!;
  assert.equal(l.owner, thief);
  assert.equal(l.state, "recovering");
  assert.equal(l.failure, null);
  assert.equal(await w.fs.get(LIVE_RELEASE_PATH), null);
  assert.equal(w.cli.deployed.length, 1, "no further target after the post-call fence");
});

test("an expired lock is recovered: wait to leaseUntil + 15 min, external checks, old run account deleted, then deploy", async () => {
  const w = world();
  const oldLease = w.clock.now() - MINUTE;
  const old = await w.gcp.createServiceAccount(PROJECT, "deploy-0000000000000000");
  w.gcp.projectPolicy.bindings!.push({ role: "roles/cloudfunctions.developer", members: [`serviceAccount:${old.email}`], condition: { expression: 'request.time < timestamp("2026-12-15T00:07:00.000Z")' } });
  const opName = `projects/${PROJECT}/locations/us-west1/operations/old-op`;
  w.gcp.cfOps.push({ name: opName, done: false, metadata: { target: `projects/${PROJECT}/locations/us-west1/functions/approve`, createTime: new Date(oldLease - 5 * MINUTE).toISOString() } });
  w.fs.docs.set(LOCK_PATH, encodeLock({ owner: "0".repeat(32), command: "deploy", leaseUntil: oldLease, state: "held", operations: [opName], deadline: null, grantExpiresAt: oldLease - 2 * MINUTE, failure: null }));
  // the old operation finishes 20 minutes into the wait
  const finishAt = w.clock.now() + 20 * MINUTE;
  w.clock.onSleep.push((now) => {
    if (now >= finishAt) w.gcp.cfOps.find((o) => o.name === opName)!.done = true;
  });
  const start = w.clock.now();
  const out = await runLockedDeploy(w.deps, w.plan);
  assert.equal(out.kind, "ok", w.logs.join("\n"));
  assert.ok(w.clock.now() >= oldLease + 15 * MINUTE);
  assert.ok(w.clock.now() - start >= 20 * MINUTE);
  assert.ok(w.gcp.calls.includes(`deleteSa:${old.uniqueId}`));
  assert.deepEqual(runMembers(w.gcp.projectPolicy), []);
  // nothing was sent to the cloud before recovery finished
  const firstCreate = w.gcp.calls.findIndex((c) => c.startsWith("createSa:deploy-") && !c.endsWith("0000000000000000"));
  assert.ok(firstCreate > w.gcp.calls.indexOf(`deleteSa:${old.uniqueId}`));
});

test("a busy lock returns busy without touching anything", async () => {
  const w = world();
  w.fs.docs.set(LOCK_PATH, encodeLock({ owner: "0".repeat(32), command: "open-remember-device", leaseUntil: w.clock.now() + 20 * MINUTE, state: "held", operations: [], deadline: null, grantExpiresAt: null, failure: null }));
  assert.equal((await runLockedDeploy(w.deps, w.plan)).kind, "busy");
  assert.deepEqual(w.gcp.calls.filter((c) => !c.startsWith("get")), []);
});

// ---------- review fixes ----------

/** liveRelease as a previous verified run of `commit` would have written it (current serving state). */
function setLiveRelease(w: ReturnType<typeof world>, o: { commit?: string; tree?: string } = {}) {
  const revisions = Object.fromEntries(FNS.map((f) => [f, w.gcp.fns.get(f)!.serviceConfig!.revision!]));
  w.fs.docs.set(LIVE_RELEASE_PATH, {
    commit: o.commit ?? "b".repeat(40),
    sourceTreeSha256: o.tree ?? w.plan.record.sourceTreeSha256,
    revisions,
    rulesRelease: { ruleset: w.gcp.release.rulesetName, updateTime: w.gcp.release.updateTime },
  });
}
const mutatingCalls = (g: FakeGcp) => g.calls.filter((c) => !c.startsWith("get"));

test("M1: rules-only at a new commit whose tree equals liveRelease's: ok, no bundle downloaded (knownGood by tree hash)", async () => {
  const w = world();
  setLiveRelease(w); // older commit, same tree
  w.gcp.objects.clear(); // bundles expired: any download would fail the check
  const out = await runLockedDeploy(w.deps, { ...w.plan, functions: [] });
  assert.equal(out.kind, "ok", w.logs.join("\n"));
  assert.equal((await w.fs.get(LIVE_RELEASE_PATH))!.commit, COMMIT);
  assert.deepEqual(w.cli.deployed, []);
});

test("M1: rules-only is refused before the lock when the functions tree differs from the record", async () => {
  const w = world();
  setLiveRelease(w, { tree: "e".repeat(64) });
  const out = await runLockedDeploy(w.deps, { ...w.plan, functions: [] });
  assert.equal(out.kind, "refused");
  if (out.kind === "refused") assert.match(out.reason, /Run the full deploy instead/);
  assert.equal(w.fs.commits, 0, "no lock transaction");
  assert.deepEqual(mutatingCalls(w.gcp), []);
});

test("M1: functions-only is refused when the live rules do not match prodRulesSha256; allowed when they do", async () => {
  const w = world(); // live rules are "old rules"
  setLiveRelease(w);
  const plan = { ...w.plan, rulesSource: null };
  const out = await runLockedDeploy(w.deps, plan);
  assert.equal(out.kind, "refused");
  if (out.kind === "refused") assert.match(out.reason, /live rules hash .* prodRulesSha256/);
  assert.equal(w.fs.commits, 0);
  assert.deepEqual(mutatingCalls(w.gcp), []);
  w.gcp.release = { ...w.gcp.release, rulesetName: w.gcp.addRuleset(RULES) };
  setLiveRelease(w);
  assert.equal((await runLockedDeploy(w.deps, plan)).kind, "ok", w.logs.join("\n"));
  assert.deepEqual(w.cli.deployed, FNS);
});

test("M1: a functions subset is refused when a skipped function does not serve its liveRelease revision", async () => {
  const w = world();
  w.gcp.release = { ...w.gcp.release, rulesetName: w.gcp.addRuleset(RULES) };
  setLiveRelease(w);
  const lr = w.fs.docs.get(LIVE_RELEASE_PATH)!;
  lr.revisions.nightlySweep = "nightlysweep-99999";
  const out = await runLockedDeploy(w.deps, { ...w.plan, functions: ["approve"], repairLiveMismatch: true });
  assert.equal(out.kind, "refused");
  if (out.kind === "refused") assert.match(out.reason, /nightlySweep: not deployed and serving/);
  assert.equal(w.fs.commits, 0);
  // and with every skipped function matching, the subset deploys and verifies
  setLiveRelease(w);
  assert.equal((await runLockedDeploy(w.deps, { ...w.plan, functions: ["approve"] })).kind, "ok", w.logs.join("\n"));
  assert.deepEqual(w.cli.deployed, ["approve"]);
});

test("M1: a partial target is refused when there is no liveRelease at all", async () => {
  const w = world();
  const out = await runLockedDeploy(w.deps, { ...w.plan, functions: [] });
  assert.equal(out.kind, "refused");
  assert.equal(w.fs.commits, 0);
});

test("M2: a run that loses the lock during cleanup does not strip the new owner's bindings nor create its account", async () => {
  const w = world();
  const old = await w.gcp.createServiceAccount(PROJECT, "deploy-0000000000000000");
  const thief = "f".repeat(32);
  const thiefMember = `serviceAccount:deploy-${thief.slice(0, 16)}@${PROJECT}.iam.gserviceaccount.com`;
  w.gcp.projectPolicy.bindings!.push({ role: "roles/cloudfunctions.developer", members: [`serviceAccount:${old.email}`, thiefMember], condition: { expression: 'request.time < timestamp("2026-12-15T00:30:00.000Z")' } });
  w.gcp.onCall = (n) => {
    if (n !== `deleteSa:${old.uniqueId}`) return;
    const cur = decodeLock(w.fs.docs.get(LOCK_PATH)!)!;
    w.fs.docs.set(LOCK_PATH, encodeLock({ ...cur, owner: thief, state: "held", leaseUntil: w.clock.now() + 30 * MINUTE }));
  };
  const out = await runLockedDeploy(w.deps, w.plan);
  assert.equal(out.kind, "lost", w.logs.join("\n"));
  assert.ok(runMembers(w.gcp.projectPolicy).includes(thiefMember), "the new owner's binding stays");
  assert.ok(!w.gcp.calls.includes("setProjectPolicy"));
  assert.ok(!w.gcp.calls.some((c) => c.startsWith("createSa:deploy-") && !c.endsWith("0000000000000000")), "no run account created after losing the lock");
  assert.equal(decodeLock(w.fs.docs.get(LOCK_PATH)!)!.owner, thief);
});

test("L4: the start comparison also sees traffic split and tags, not only serviceConfig.revision", async () => {
  const w = world();
  setLiveRelease(w, { commit: COMMIT });
  const svc = w.gcp.services.get(w.gcp.fns.get("approve")!.serviceConfig!.service!)!;
  svc.trafficStatuses!.push({ revision: "approve-old", percent: 0, tag: "preview" });
  const out = await runLockedDeploy(w.deps, w.plan);
  assert.equal(out.kind, "refused");
  if (out.kind === "refused") assert.match(out.reason, /approve: traffic traffic tag/);
  assert.equal(await w.fs.get(LOCK_PATH), null);
  assert.ok(!w.gcp.calls.some((c) => c.startsWith("createSa:")));
});

test("L5: a cleanup failure after liveRelease was written is ok with cleanupFailure, never verify_failed", async () => {
  const w = world();
  const orig = w.gcp.deleteServiceAccount.bind(w.gcp);
  w.gcp.deleteServiceAccount = async (p, id) => {
    if (w.fs.docs.get(LIVE_RELEASE_PATH)) throw new Error("iam unavailable");
    return orig(p, id);
  };
  const out = await runLockedDeploy(w.deps, w.plan);
  assert.equal(out.kind, "ok", w.logs.join("\n"));
  if (out.kind === "ok") assert.match(out.cleanupFailure ?? "", /iam unavailable/);
  assert.equal((await w.fs.get(LIVE_RELEASE_PATH))!.commit, COMMIT);
  const l = decodeLock(w.fs.docs.get(LOCK_PATH)!)!;
  assert.equal(l.state, "held", "left to expire for the next run's recovery");
  assert.equal(l.failure, null);
});
