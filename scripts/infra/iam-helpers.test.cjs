// node --test scripts/infra/iam-helpers.test.cjs
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const H = require("./iam-helpers.cjs");

const RT = "serviceAccount:epc-fn-runtime@p.iam.gserviceaccount.com";
const MS = "serviceAccount:epc-fn-mail-send@p.iam.gserviceaccount.com";
const OCR = "serviceAccount:epc-fn-ocr@p.iam.gserviceaccount.com";
const OTHER = "serviceAccount:other@p.iam.gserviceaccount.com";
const USER = "user:owner@example.com";

/** A fake fetch that serves one IAM policy and records setIamPolicy bodies. */
function fakeIam(initial) {
  const state = { policy: JSON.parse(JSON.stringify(initial)), sets: [], calls: [] };
  const fetchImpl = async (url, init) => {
    state.calls.push({ url, method: init.method || "GET", headers: init.headers });
    if (url.endsWith(":getIamPolicy")) return res(200, state.policy);
    if (url.endsWith(":setIamPolicy")) {
      const body = JSON.parse(init.body);
      state.sets.push(body.policy);
      state.policy = body.policy;
      return res(200, body.policy);
    }
    return res(404, { error: "nope" });
  };
  return { state, api: H.makeApi(fetchImpl, { Authorization: "Bearer x" }) };
}
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const projectPolicy = { get: { url: "https://x/p:getIamPolicy", method: "POST", body: { options: { requestedPolicyVersion: 3 } } }, set: { url: "https://x/p:setIamPolicy" } };

test("mergeBindings adds missing members only and reports them", () => {
  const pol = { etag: "e1", bindings: [{ role: "roles/a", members: [RT] }] };
  const { policy, changes } = H.mergeBindings(pol, { "roles/a": [RT, MS], "roles/b": [RT] });
  assert.deepEqual(changes, [`+ roles/a ${MS}`, `+ roles/b ${RT}`]);
  assert.deepEqual(policy.bindings, [{ role: "roles/a", members: [RT, MS] }, { role: "roles/b", members: [RT] }]);
  assert.equal(policy.etag, "e1");
  assert.deepEqual(pol.bindings[0].members, [RT], "input not mutated");
});

test("mergeBindings ignores conditional bindings for the same role", () => {
  const cond = { title: "t", expression: "true" };
  const { policy, changes } = H.mergeBindings({ bindings: [{ role: "roles/a", members: [RT], condition: cond }] }, { "roles/a": [RT] });
  assert.equal(changes.length, 1);
  assert.equal(policy.bindings.length, 2);
});

test("removeMembers removes only our accounts from the listed roles and keeps others", () => {
  const pol = {
    version: 3,
    etag: "e",
    bindings: [
      { role: "roles/run.invoker", members: [RT, MS, OTHER, USER] },
      { role: "roles/iam.serviceAccountTokenCreator", members: [RT] },
      { role: "roles/datastore.user", members: [RT, MS] },
      { role: "roles/run.invoker", members: [OCR], condition: { title: "c", expression: "true" } },
    ],
  };
  const { policy, changes } = H.removeMembers(pol, ["roles/run.invoker", "roles/iam.serviceAccountTokenCreator"], [RT, MS, OCR]);
  assert.deepEqual(policy.bindings, [
    { role: "roles/run.invoker", members: [OTHER, USER] },
    { role: "roles/datastore.user", members: [RT, MS] },
  ]);
  assert.equal(changes.length, 4);
  assert.ok(changes.some((c) => c.includes("condition: c")));
  assert.equal(pol.bindings.length, 4, "input not mutated");
});

test("removeMembers is a no-op on a clean policy", () => {
  const { changes } = H.removeMembers({ bindings: [{ role: "roles/run.invoker", members: [OTHER] }] }, ["roles/run.invoker"], [RT]);
  assert.deepEqual(changes, []);
});

test("updatePolicy writes once with etag, then is idempotent", async () => {
  const { state, api } = fakeIam({ etag: "e1", bindings: [{ role: "roles/run.invoker", members: [OTHER] }] });
  const add = { "roles/run.invoker": [RT] };
  const c1 = await H.updatePolicy(api, { ...projectPolicy, mutate: (cur) => H.mergeBindings(cur, add) });
  assert.deepEqual(c1, [`+ roles/run.invoker ${RT}`]);
  assert.equal(state.sets.length, 1);
  assert.equal(state.sets[0].etag, "e1");
  assert.equal(state.sets[0].__status, undefined, "no helper fields sent");
  const c2 = await H.updatePolicy(api, { ...projectPolicy, mutate: (cur) => H.mergeBindings(cur, add) });
  assert.deepEqual(c2, []);
  assert.equal(state.sets.length, 1, "no second write");
  assert.equal(state.calls[0].method, "POST");
  assert.equal(state.calls[0].headers.Authorization, "Bearer x");
});

test("updatePolicy dry run computes the diff without writing", async () => {
  const { state, api } = fakeIam({ bindings: [{ role: "roles/run.invoker", members: [RT, OTHER] }] });
  const c = await H.updatePolicy(api, { ...projectPolicy, dryRun: true, mutate: (cur) => H.removeMembers(cur, ["roles/run.invoker"], [RT]) });
  assert.deepEqual(c, [`- roles/run.invoker ${RT}`]);
  assert.equal(state.sets.length, 0);
});

test("updatePolicy removal keeps other members and sets version 3 when conditions remain", async () => {
  const cond = { title: "c", expression: "true" };
  const { state, api } = fakeIam({ bindings: [{ role: "roles/run.invoker", members: [RT, OTHER] }, { role: "roles/x", members: [USER], condition: cond }] });
  await H.updatePolicy(api, { ...projectPolicy, mutate: (cur) => H.removeMembers(cur, ["roles/run.invoker"], [RT]) });
  assert.deepEqual(state.policy.bindings[0], { role: "roles/run.invoker", members: [OTHER] });
  assert.equal(state.policy.version, 3);
});

test("makeApi throws on errors, including 409 unless allowed", async () => {
  const api = H.makeApi(async () => res(409, { error: "exists" }), {});
  await assert.rejects(api("https://x/setIamPolicy", { method: "POST" }), /409/);
  const r = await api("https://x/create", { method: "POST", allow: [409] });
  assert.equal(r.__status, 409);
});

test("eventarcTargets picks event triggers with their trigger SA and skips others", () => {
  const fns = [
    { name: "projects/p/locations/us-west1/functions/onMailJob", eventTrigger: { serviceAccountEmail: "epc-fn-mail-send@p.iam.gserviceaccount.com" }, serviceConfig: { service: "projects/p/locations/us-west1/services/onmailjob" } },
    { name: "projects/p/locations/us-west1/functions/submitClaim", serviceConfig: { service: "projects/p/locations/us-west1/services/submitclaim" } },
    { name: "projects/p/locations/us-west1/functions/noSa", eventTrigger: {}, serviceConfig: { service: "s" } },
    { name: "projects/p/locations/us-west1/functions/noSvc", eventTrigger: { serviceAccountEmail: "a@b" } },
  ];
  const { targets, skipped } = H.eventarcTargets(fns);
  assert.deepEqual(targets, [{ name: "onMailJob", service: "projects/p/locations/us-west1/services/onmailjob", member: `serviceAccount:epc-fn-mail-send@p.iam.gserviceaccount.com` }]);
  assert.deepEqual(skipped.map((s) => s.name), ["noSa", "noSvc"]);
});

test("mergeLifecycleRule keeps existing rules and is idempotent", () => {
  const rule = { action: { type: "Delete" }, condition: { age: 7, matchesPrefix: ["uploads/"] } };
  const existing = { rule: [{ action: { type: "SetStorageClass", storageClass: "COLDLINE" }, condition: { age: 365 } }] };
  const a = H.mergeLifecycleRule(existing, rule);
  assert.equal(a.changed, true);
  assert.equal(a.lifecycle.rule.length, 2);
  assert.deepEqual(a.lifecycle.rule[0], existing.rule[0]);
  const reordered = { rule: [{ condition: { matchesPrefix: ["uploads/"], age: 7 }, action: { type: "Delete" } }] };
  const b = H.mergeLifecycleRule(reordered, rule);
  assert.equal(b.changed, false);
  assert.ok(H.hasLifecycleRule(reordered, rule));
  assert.equal(H.mergeLifecycleRule(undefined, rule).lifecycle.rule.length, 1);
  assert.ok(!H.hasLifecycleRule({ rule: [{ action: { type: "Delete" }, condition: { age: 30, matchesPrefix: ["uploads/"] } }] }, rule));
});

test("waitOperation polls until done and surfaces errors", async () => {
  let n = 0;
  const api = async () => (++n < 3 ? { done: false } : { done: true, response: {} });
  const op = await H.waitOperation(api, "u", { sleep: async () => {} });
  assert.equal(op.done, true);
  assert.equal(n, 3);
  await assert.rejects(H.waitOperation(async () => ({ done: true, error: { code: 7 } }), "u", { sleep: async () => {} }), /operation failed/);
});

test("parseArgs separates flags", () => {
  const { positional, flags } = H.parseArgs(["p", "--remove-project-wide", "--dry-run"]);
  assert.deepEqual(positional, ["p"]);
  assert.ok(flags.has("dry-run") && flags.has("remove-project-wide"));
});

test("functionUri reads serviceConfig.uri, then url", () => {
  assert.equal(H.functionUri({ serviceConfig: { uri: "https://ocrinfer-abc-uw.a.run.app" }, url: "https://x" }), "https://ocrinfer-abc-uw.a.run.app");
  assert.equal(H.functionUri({ url: "https://y" }), "https://y");
  assert.equal(H.functionUri({}), "");
  assert.equal(H.functionUri(undefined), "");
});

test("setEnvLine replaces or appends one KEY= line and keeps the rest", () => {
  const base = "# comment\nMAIL_MODE=sandbox\nAPP_BASE_URL=https://a\n";
  const a = H.setEnvLine(base, "OCR_INFER_URL", "https://u");
  assert.equal(a.text, base + "OCR_INFER_URL=https://u\n");
  assert.equal(a.changed, true);
  assert.equal(a.before, null);
  const b = H.setEnvLine(a.text, "OCR_INFER_URL", "https://u");
  assert.equal(b.changed, false);
  assert.equal(b.before, "https://u");
  const c = H.setEnvLine("OCR_INFER_URL=\nX=1\nOCR_INFER_URL=old", "OCR_INFER_URL", "https://v");
  assert.equal(c.text, "OCR_INFER_URL=https://v\nX=1\n");
  assert.equal(c.before, "");
  assert.equal(H.setEnvLine("", "K", "v").text, "K=v\n");
});
