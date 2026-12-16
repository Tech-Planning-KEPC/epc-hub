import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { impersonatedAdc, isolatedEnv } from "../lib/cliRunner.ts";
import { deployList, loadJudgmentConstants, scanJudgmentVersion } from "../lib/entrypoints.ts";
import { decodeFields, encodeFields } from "../lib/firestore.ts";
import { applyRunGrant, memberGrantExpiry, removeMembers, runAccountOfMember, runServiceAccountId } from "../lib/iamPolicy.ts";
import { judgeVector, runVectors, VECTORS, type Probes, type VectorFields } from "../lib/judgmentVectors.ts";
import { selectUids, endRememberedSessions, type Candidate } from "../lib/endSessions.ts";
import { checkJudgmentEnv, checkTraffic, compareWithLiveRelease, matchDeployOperations, sameSnapshot } from "../lib/operations.ts";
import { checkProdRulesSource, classifyDevRules, DEV_MARKER, devRulesTransform, sha256Text } from "../lib/rulesSource.ts";
import { readZip, sourceTreeSha256, zipTreeSha256 } from "../lib/treeHash.ts";
import { setEnvLine } from "../deploy-helpers.ts";
import { makeZip } from "./fakes.ts";

// ---------- IAM ----------
test("run account id is deploy-<16> from the owner random", () => {
  assert.equal(runServiceAccountId("0123456789abcdef0123456789abcdef"), "deploy-0123456789abcdef");
  assert.throws(() => runServiceAccountId("short"));
});

test("applyRunGrant writes one conditional binding per role and drops the member's earlier bindings", () => {
  const m = "serviceAccount:deploy-0123456789abcdef@p-dev.iam.gserviceaccount.com";
  const p0 = { etag: "e1", bindings: [{ role: "roles/owner", members: ["user:o@example.com"] }, { role: "roles/run.admin", members: [m], condition: { expression: 'request.time < timestamp("2026-01-01T00:00:00.000Z")' } }] };
  const exp = Date.parse("2026-12-15T00:18:00Z");
  const p = applyRunGrant(p0, m, ["roles/a", "roles/b", "roles/a"], exp, "x");
  assert.equal(p.version, 3);
  assert.equal(p.etag, "e1");
  const mine = p.bindings!.filter((b) => b.members.includes(m));
  assert.deepEqual(mine.map((b) => b.role), ["roles/a", "roles/b"]);
  for (const b of mine) assert.equal(b.condition!.expression, 'request.time < timestamp("2026-12-15T00:18:00.000Z")');
  assert.equal(memberGrantExpiry(p, m), exp);
  assert.equal(p0.bindings.length, 2, "input not mutated");
});

test("deleted-member form is recognised as a run account and removed", () => {
  const live = "serviceAccount:deploy-aaaaaaaaaaaaaaaa@p-dev.iam.gserviceaccount.com";
  const dead = "deleted:serviceAccount:deploy-bbbbbbbbbbbbbbbb@p-dev.iam.gserviceaccount.com?uid=123";
  assert.equal(runAccountOfMember(live, "p-dev"), "deploy-aaaaaaaaaaaaaaaa@p-dev.iam.gserviceaccount.com");
  assert.equal(runAccountOfMember(dead, "p-dev"), "deploy-bbbbbbbbbbbbbbbb@p-dev.iam.gserviceaccount.com");
  assert.equal(runAccountOfMember("serviceAccount:deploy-x@p-dev.iam.gserviceaccount.com", "p-dev"), null);
  assert.equal(runAccountOfMember(live, "other"), null);
  const r = removeMembers({ bindings: [{ role: "r", members: [live, dead] }, { role: "s", members: ["user:o@example.com"] }] }, (x) => !!runAccountOfMember(x, "p-dev"));
  assert.equal(r.removed.length, 2);
  assert.deepEqual(r.policy.bindings, [{ role: "s", members: ["user:o@example.com"] }]);
});

// ---------- operations ----------
test("operations: only this function's operations created at/after the deploy start", () => {
  const target = "projects/p/locations/r/functions/a";
  const ops = [
    { name: "o1", metadata: { target, createTime: "2026-12-15T00:00:00Z" } },
    { name: "o2", metadata: { target, createTime: "2026-12-15T00:00:10Z" } },
    { name: "o3", metadata: { target: "projects/p/locations/r/functions/b", createTime: "2026-12-15T00:00:20Z" } },
    { name: "o4", metadata: { target: `${target}x`, createTime: "2026-12-15T00:00:20Z" } },
  ];
  assert.deepEqual(matchDeployOperations(ops, target, Date.parse("2026-12-15T00:00:05Z")).map((o) => o.name), ["o2"]);
});

test("traffic: 100% to the build's revision, no other traffic, no tags", () => {
  const svc = (st: any[], extra: any = {}) => ({ name: "s/x", trafficStatuses: st, ...extra });
  assert.equal(checkTraffic(svc([{ revision: "r2", percent: 100 }]), "r2").ok, true);
  assert.equal(checkTraffic(svc([{ revision: "r2", percent: 90 }, { revision: "r1", percent: 10 }]), "r2").ok, false);
  assert.equal(checkTraffic(svc([{ revision: "r2", percent: 100 }, { revision: "r1", percent: 0, tag: "old" }]), "r2").ok, false);
  assert.equal(checkTraffic(svc([{ revision: "r1", percent: 100 }]), "r2").ok, false);
  assert.equal(checkTraffic(svc([{ revision: "r2", percent: 100 }], { reconciling: true }), "r2").ok, false);
  assert.equal(checkTraffic(svc([{ revision: "r2", percent: 100 }], { traffic: [{ tag: "t", revision: "r1" }] }), "r2").ok, false);
});

test("judgment env: integer, >= floor, == build when given", () => {
  const rev = (v?: string) => ({ name: "x/revisions/r", containers: [{ env: v == null ? [] : [{ name: "SESSION_JUDGMENT_VERSION", value: v }] }] });
  assert.equal(checkJudgmentEnv(rev("2"), "SESSION_JUDGMENT_VERSION", 1).ok, true);
  assert.equal(checkJudgmentEnv(rev("0"), "SESSION_JUDGMENT_VERSION", 1).ok, false);
  assert.equal(checkJudgmentEnv(rev("1.5"), "SESSION_JUDGMENT_VERSION", 1).ok, false);
  assert.equal(checkJudgmentEnv(rev(), "SESSION_JUDGMENT_VERSION", 1).ok, false);
  assert.equal(checkJudgmentEnv(rev("2"), "SESSION_JUDGMENT_VERSION", 1, 3).ok, false);
});

test("liveRelease comparison finds rule, revision and membership differences", () => {
  const lr = { commit: "c", sourceTreeSha256: "t", revisions: { a: "a-1", b: "b-1" }, rulesRelease: { ruleset: "projects/p/rulesets/r1", updateTime: "u1" } };
  assert.deepEqual(compareWithLiveRelease(lr, { revisions: { a: "a-1", b: "b-1" }, rulesRelease: { ruleset: "r1", updateTime: "u1" } }), []);
  const d = compareWithLiveRelease(lr, { revisions: { a: "a-2", c: "c-1" }, rulesRelease: { ruleset: "r2", updateTime: "u2" } });
  assert.equal(d.length, 5);
});

test("stability snapshots", () => {
  const a = { rulesUpdateTime: "u", rulesRuleset: "r", functions: { f: { revision: "1", traffic: "x" } } };
  assert.equal(sameSnapshot(a, structuredClone(a)).ok, true);
  assert.equal(sameSnapshot(a, { ...a, rulesUpdateTime: "v" }).ok, false);
  assert.equal(sameSnapshot(a, { ...a, functions: { f: { revision: "2", traffic: "x" } } }).ok, false);
});

// ---------- tree hash ----------
test("sourceTreeSha256 ignores order and zip metadata, excludes .env files", () => {
  const files = [
    { path: "lib/index.js", content: "a" },
    { path: "package.json", content: "{}" },
  ];
  const h1 = zipTreeSha256(makeZip(files, { dosTime: 1 }));
  const h2 = zipTreeSha256(makeZip([...files].reverse(), { dosTime: 999, deflate: true }));
  assert.equal(h1.sha256, h2.sha256);
  const withEnv = zipTreeSha256(makeZip([...files, { path: ".env", content: "X=1" }, { path: ".env.p-dev", content: "Y=2" }, { path: "lib/.env.local", content: "" }]));
  assert.equal(withEnv.sha256, h1.sha256);
  assert.deepEqual(withEnv.excludedFiles, [".env", ".env.p-dev", "lib/.env.local"]);
  const changed = zipTreeSha256(makeZip([{ path: "lib/index.js", content: "b" }, files[1]]));
  assert.notEqual(changed.sha256, h1.sha256);
  const renamed = sourceTreeSha256([{ path: "lib/index2.js", content: Buffer.from("a") }, { path: "package.json", content: Buffer.from("{}") }]);
  assert.notEqual(renamed.sha256, h1.sha256);
  assert.equal(h1.fileCount, 2);
});

test("tree hash format is path NUL sha256 newline, sorted by bytes", async () => {
  const { createHash } = await import("node:crypto");
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const expect = sha(`a\0${sha("1")}\nb/c\0${sha("2")}\n`);
  assert.equal(sourceTreeSha256([{ path: "b/c", content: Buffer.from("2") }, { path: "./a", content: Buffer.from("1") }]).sha256, expect);
});

test("tree hash refuses unsafe or duplicate paths", () => {
  assert.throws(() => sourceTreeSha256([{ path: "../x", content: Buffer.from("") }]));
  assert.throws(() => sourceTreeSha256([{ path: "a", content: Buffer.from("") }, { path: "./a", content: Buffer.from("") }]));
  assert.throws(() => readZip(Buffer.from("not a zip at all, definitely not")));
});

// ---------- rules ----------
const PROD = `rules_version = '2';\nfunction staff() { return sessionAlive() ${DEV_MARKER}; }\n`;
test("prod rules floor checks", () => {
  assert.deepEqual(checkProdRulesSource(PROD), []);
  assert.equal(checkProdRulesSource(PROD.replace("sessionAlive()", "true")).length, 1);
  assert.equal(checkProdRulesSource(PROD.replace(DEV_MARKER, "")).length, 1);
  assert.ok(checkProdRulesSource(devRulesTransform(PROD)).length >= 1);
});

test("dev rules bind to this commit's prod source or its fixed transform only", () => {
  assert.equal(classifyDevRules(sha256Text(PROD), PROD), "prod");
  assert.equal(classifyDevRules(sha256Text(devRulesTransform(PROD)), PROD), "dev_transform");
  assert.equal(classifyDevRules(sha256Text(PROD + "\n"), PROD), null);
  assert.equal(classifyDevRules(sha256Text("x"), "no marker"), null);
});

// ---------- vectors ----------
test("vector judging needs rules == server == expected, and an allowed deny code", () => {
  const v = VECTORS.find((x) => x.id === "staff_boundary_equal_denies")!;
  assert.equal(judgeVector(v, "deny", "deny", "session_released").ok, true);
  assert.equal(judgeVector(v, "deny", "allow").ok, false);
  assert.equal(judgeVector(v, "allow", "allow").ok, false);
  assert.equal(judgeVector(v, "deny", "deny", "session_expired").ok, false);
});

test("vectors follow C: boundary equal denies, 1 ms later allows; admin ignores the map", () => {
  const t = 1_800_000_000;
  const now = t * 1000 + 5000;
  const byId = (id: string) => VECTORS.find((x) => x.id === id)!;
  // C1: invalid when t*1000 <= sessionsEndedAt + 2000
  const inv = (f: VectorFields) => f.sessionsEndedAt != null && t * 1000 <= f.sessionsEndedAt.getTime() + 2000;
  assert.equal(inv(byId("staff_boundary_equal_denies").setup(t, now)), true);
  assert.equal(inv(byId("staff_boundary_1ms_before_allows").setup(t, now)), false);
  assert.equal(inv(byId("staff_boundary_within_margin_denies").setup(t, now)), true);
});

test("runVectors restores the original fields and skips admin vectors without a second factor", async () => {
  let state: VectorFields = { sessionsEndedAt: new Date(1) };
  const applied: VectorFields[] = [];
  const p: Probes = {
    now: () => 1_800_000_000_000,
    signIn: async (a) => (a.accountType === "admin" ? { skipped: "mfa" } : { idToken: "t", authTime: 1_799_999_000 }),
    snapshot: async () => structuredClone(state),
    apply: async (_u, f) => {
      applied.push(f);
      state = f;
    },
    probeRules: async () => "allow",
    probeServer: async () => ({ verdict: "allow" }),
  };
  const r = await runVectors(p, [
    { label: "s", uid: "u1", accountId: "A", accountType: "staff", password: "x" },
    { label: "a", uid: "u2", accountId: "B", accountType: "admin", password: "x" },
  ]);
  assert.equal(r.ok, false); // deny vectors fail against an always-allow fake
  assert.deepEqual(state, { sessionsEndedAt: new Date(1) });
  assert.ok(r.results.filter((x) => x.id.startsWith("admin")).every((x) => x.ok && x.note === "mfa"));
});

// ---------- end sessions ----------
test("end-remembered-sessions selects only live remember keys and is a dry run by default", async () => {
  const now = Date.parse("2026-12-15T00:00:00Z");
  const c: Candidate[] = [
    { uid: "u1", accountId: "A", rememberUntil: { "1": new Date(now + 1) } },
    { uid: "u2", accountId: "B", rememberUntil: { "1": new Date(now) } },
    { uid: "u3", accountId: null, rememberUntil: {} },
  ];
  assert.deepEqual(selectUids(c, now).map((x) => x.uid), ["u1"]);
  const calls: string[] = [];
  const adapter = { listActiveWithRememberKeys: async () => c, endAll: async (uid: string, ctx: any) => void calls.push(`${uid}:${ctx.requestId}`) };
  const dry = await endRememberedSessions(adapter, { nowMs: now, dryRun: true, operator: "o", reason: "r", runId: "run1", log: () => {} });
  assert.deepEqual(calls, []);
  assert.deepEqual(dry.selected, ["u1"]);
  const real = await endRememberedSessions(adapter, { nowMs: now, dryRun: false, operator: "o", reason: "r", runId: "run1", log: () => {} });
  assert.deepEqual(calls, ["u1:ops-run1-u1"]);
  assert.deepEqual(real.ended, ["u1"]);
});

// ---------- deploy helpers ----------
test("setEnvLine replaces, de-duplicates or appends", () => {
  assert.deepEqual(setEnvLine("A=1\nSESSION_JUDGMENT_VERSION=0\nSESSION_JUDGMENT_VERSION=9\n", "SESSION_JUDGMENT_VERSION", "1"), { text: "A=1\nSESSION_JUDGMENT_VERSION=1\n", changed: true });
  assert.deepEqual(setEnvLine("A=1\n", "K", "2"), { text: "A=1\nK=2\n", changed: true });
  assert.deepEqual(setEnvLine("K=2", "K", "2"), { text: "K=2", changed: false });
});

test("judgment constants come from functions/lib/entrypoints.js", () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-ep-"));
  try {
    assert.equal(scanJudgmentVersion(dir), null);
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(
      join(dir, "lib/entrypoints.js"),
      'exports.SESSION_JUDGMENT_VERSION = void 0;\nexports.SESSION_JUDGMENT_VERSION = 2;\nexports.STAFF_ENTRYPOINTS = ["getMyAccount","approve"];\nexports.NON_STAFF_ENTRYPOINTS = ["nightlySweep"];\n',
    );
    assert.deepEqual(scanJudgmentVersion(dir), { version: 2, file: "lib/entrypoints.js" });
    const c = loadJudgmentConstants(dir);
    assert.equal(c.version, 2);
    assert.deepEqual(deployList(c), { names: ["approve", "getMyAccount", "nightlySweep"], complete: true });
    writeFileSync(join(dir, "lib/entrypoints.js"), 'exports.SESSION_JUDGMENT_VERSION = 2;\nexports.STAFF_ENTRYPOINTS = ["a"];\nexports.NON_STAFF_ENTRYPOINTS = ["a"];\n');
    // require cache: load from a fresh copy
    const dir2 = mkdtempSync(join(tmpdir(), "ops-ep-"));
    mkdirSync(join(dir2, "lib"));
    writeFileSync(join(dir2, "lib/entrypoints.js"), 'exports.SESSION_JUDGMENT_VERSION = 2;\nexports.STAFF_ENTRYPOINTS = ["a"];\nexports.NON_STAFF_ENTRYPOINTS = ["a"];\n');
    assert.throws(() => loadJudgmentConstants(dir2), /both/);
    rmSync(dir2, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- CLI isolation ----------
test("the CLI env carries no operator credentials and points HOME/XDG/CLOUDSDK at the temp folder", () => {
  const env = isolatedEnv("/tmp/x", { PATH: "/bin", HOME: "/home/op", FIREBASE_TOKEN: "t", GOOGLE_APPLICATION_CREDENTIALS: "/k.json", CLOUDSDK_CONFIG: "/home/op/.config/gcloud", SECRET: "s" });
  assert.equal(env.HOME, "/tmp/x");
  assert.equal(env.XDG_CONFIG_HOME, "/tmp/x/.config");
  assert.equal(env.CLOUDSDK_CONFIG, "/tmp/x/.config/gcloud");
  assert.equal(env.PATH, "/bin");
  for (const k of ["FIREBASE_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS", "SECRET"]) assert.equal(env[k], undefined);
});

test("impersonation ADC uses the numeric uniqueId only", () => {
  const a = impersonatedAdc({ type: "authorized_user" }, "1234567890");
  assert.equal(a.service_account_impersonation_url, "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/1234567890:generateAccessToken");
  assert.throws(() => impersonatedAdc({}, "deploy-x@p.iam.gserviceaccount.com"));
});

// ---------- Firestore codec ----------
test("Firestore value codec round-trips", () => {
  const v = { a: 1, b: 1.5, c: "x", d: true, e: null, f: new Date(5), g: [1, "y"], h: { i: new Date(6) } };
  assert.deepEqual(decodeFields(encodeFields(v)), v);
});
