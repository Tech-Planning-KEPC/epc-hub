// Pure helpers for scripts/infra/setup-project.cjs (design 6.9.6, 6.9.8, 17장 A9).
// No network access here except through the `api` function passed in, so these can be unit-tested
// with a mocked fetch (node --test scripts/infra/iam-helpers.test.cjs).
"use strict";

/**
 * Make a JSON REST caller. `fetchImpl` is injectable for tests. Non-2xx throws, except statuses listed in
 * `init.allow` (e.g. [409] for "already exists" on create calls). A 409 from setIamPolicy (etag conflict)
 * therefore still throws. The HTTP status is returned as `__status`.
 */
function makeApi(fetchImpl, headers) {
  return async function api(url, initIn = {}) {
    const { allow = [], ...init } = initIn;
    const r = await fetchImpl(url, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    const t = await r.text();
    let d = {};
    if (t) {
      try {
        d = JSON.parse(t);
      } catch {
        d = { raw: t };
      }
    }
    if (!r.ok && !allow.includes(r.status)) {
      const err = new Error(`${init.method || "GET"} ${url}: ${r.status} ${t.slice(0, 300)}`);
      err.status = r.status;
      throw err;
    }
    d.__status = r.status;
    return d;
  };
}

const clone = (x) => JSON.parse(JSON.stringify(x));

/**
 * Add members to unconditional bindings. Returns { policy, changes } where `changes` lists
 * "role member" strings that were actually added. Does not mutate the input.
 */
function mergeBindings(policy, add) {
  const pol = clone(policy || {});
  delete pol.__status;
  pol.bindings = pol.bindings || [];
  const changes = [];
  for (const [role, members] of Object.entries(add)) {
    let b = pol.bindings.find((x) => x.role === role && !x.condition);
    if (!b) pol.bindings.push((b = { role, members: [] }));
    b.members = b.members || [];
    for (const m of members) {
      if (!b.members.includes(m)) {
        b.members.push(m);
        changes.push(`+ ${role} ${m}`);
      }
    }
  }
  return { policy: pol, changes };
}

/**
 * Remove the given members from every binding of the given roles (conditional bindings included,
 * since a condition does not make a project-wide grant narrower in resource scope). Other members
 * stay. A binding left with no members is dropped. Does not mutate the input.
 */
function removeMembers(policy, roles, members) {
  const pol = clone(policy || {});
  delete pol.__status;
  pol.bindings = pol.bindings || [];
  const changes = [];
  const out = [];
  for (const b of pol.bindings) {
    if (!roles.includes(b.role)) {
      out.push(b);
      continue;
    }
    const keep = [];
    for (const m of b.members || []) {
      if (members.includes(m)) changes.push(`- ${b.role} ${m}${b.condition ? ` (condition: ${b.condition.title || b.condition.expression})` : ""}`);
      else keep.push(m);
    }
    if (keep.length) out.push({ ...b, members: keep });
  }
  pol.bindings = out;
  return { policy: pol, changes };
}

/**
 * Read-modify-write an IAM policy. `get` and `set` are { url, method, body? }.
 * When `dryRun` is true, only computes and returns the changes.
 */
async function updatePolicy(api, { get, set, mutate, dryRun = false, setBodyExtra = {} }) {
  const cur = await api(get.url, { method: get.method || "GET", ...(get.body ? { body: JSON.stringify(get.body) } : {}) });
  const { policy, changes } = mutate(cur);
  if (changes.length && !dryRun) {
    // Keep version 3 when the policy has conditions (required by setIamPolicy).
    if (policy.bindings.some((b) => b.condition)) policy.version = 3;
    await api(set.url, { method: set.method || "POST", body: JSON.stringify({ policy, ...setBodyExtra }) });
  }
  return changes;
}

/**
 * From a Cloud Functions v2 list response, pick event-triggered functions and the Cloud Run
 * service + trigger service account to bind. Functions without eventTrigger (callable, onRequest,
 * scheduled) are left to the Firebase CLI. Returns { targets, skipped }.
 */
function eventarcTargets(functions) {
  const targets = [];
  const skipped = [];
  for (const f of functions || []) {
    const name = String(f.name || "").split("/").pop();
    if (!f.eventTrigger) continue;
    const service = f.serviceConfig && f.serviceConfig.service;
    const saEmail = f.eventTrigger.serviceAccountEmail;
    if (!service) {
      skipped.push({ name, reason: "no serviceConfig.service" });
      continue;
    }
    if (!saEmail) {
      skipped.push({ name, reason: "no eventTrigger.serviceAccountEmail" });
      continue;
    }
    targets.push({ name, service, member: `serviceAccount:${saEmail}` });
  }
  return { targets, skipped };
}

/** Merge one lifecycle rule into an existing lifecycle config without dropping other rules. */
function mergeLifecycleRule(lifecycle, rule) {
  const rules = clone((lifecycle && lifecycle.rule) || []);
  const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
  if (rules.some((r) => same(r, rule))) return { lifecycle: { rule: rules }, changed: false };
  rules.push(clone(rule));
  return { lifecycle: { rule: rules }, changed: true };
}

/** True when `lifecycle` contains `rule` (key order independent). */
function hasLifecycleRule(lifecycle, rule) {
  return ((lifecycle && lifecycle.rule) || []).some((r) => JSON.stringify(canon(r)) === JSON.stringify(canon(rule)));
}

function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = canon(v[k]);
    return o;
  }
  return v;
}

/** Poll a long-running operation until done. Throws on op error or timeout. */
async function waitOperation(api, opUrl, { intervalMs = 2000, timeoutMs = 120000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const op = await api(opUrl);
    if (op.done) {
      if (op.error) throw new Error(`operation failed: ${JSON.stringify(op.error).slice(0, 300)}`);
      return op;
    }
    if (Date.now() > until) throw new Error(`operation timed out: ${opUrl}`);
    await sleep(intervalMs);
  }
}

/** The deployed URL of a Cloud Functions v2 function resource (serviceConfig.uri, else url), or "". */
function functionUri(fn) {
  return String((fn && ((fn.serviceConfig && fn.serviceConfig.uri) || fn.url)) || "");
}

/**
 * Set KEY=value in the text of a dotenv file (functions/.env.<projectId>): replace the existing line (the first;
 * later duplicates are dropped) or append one. Other lines are kept as they are. Returns { text, changed, before }.
 */
function setEnvLine(text, key, value) {
  const lines = String(text || "").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const re = new RegExp(`^\\s*${key}\\s*=`);
  let before = null;
  const out = [];
  for (const l of lines) {
    if (re.test(l)) {
      if (before === null) {
        before = l.slice(l.indexOf("=") + 1).trim();
        out.push(`${key}=${value}`);
      }
      continue;
    }
    out.push(l);
  }
  if (before === null) out.push(`${key}=${value}`);
  const next = out.join("\n") + "\n";
  return { text: next, changed: next !== String(text || ""), before };
}

/** Parse argv into { positional, flags }. */
function parseArgs(argv) {
  const positional = [];
  const flags = new Set();
  for (const a of argv) (a.startsWith("--") ? flags.add(a.slice(2)) : positional.push(a));
  return { positional, flags };
}

module.exports = { makeApi, mergeBindings, removeMembers, updatePolicy, eventarcTargets, mergeLifecycleRule, hasLifecycleRule, waitOperation, parseArgs, functionUri, setEnvLine };
