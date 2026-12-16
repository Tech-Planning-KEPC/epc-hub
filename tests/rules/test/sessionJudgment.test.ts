// 9.10.2 C session judgment in the rules (sessionAlive()), with the vectors shared with the server tests (H).
import { afterAll, beforeAll, describe, it } from "vitest";
import { assertFails, assertSucceeds, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { anonTokenOpts, makeEnv, nowSec, staffTokenOpts } from "./env";
import { SESSION_VECTORS, vectorValues } from "../../vectors/sessionVectors";

let env: RulesTestEnvironment;
const NOW = Date.now();

const uidOf = (i: number) => `vec-${i}`;
const acctOf = (i: number) => `vec-acct-${i}`;

beforeAll(async () => {
  env = await makeEnv({ projectSuffix: "-session" });
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    for (const [i, v] of SESSION_VECTORS.entries()) {
      const x = vectorValues(v, NOW);
      const doc: Record<string, unknown> = {
        accountId: acctOf(i),
        accountType: v.accountType,
        scopeCode: v.accountType === "dept" ? "10.1" : v.accountType === "chair" ? "10" : null,
        status: v.status ?? "active",
        createdFor: "test",
      };
      if (x.rememberUntilMs !== null) doc.rememberUntil = { [x.key]: new Date(x.rememberUntilMs) };
      if (x.sessionsEndedAtMs !== null) doc.sessionsEndedAt = new Date(x.sessionsEndedAtMs);
      if (v.mustChange) Object.assign(doc, { mustChange: true, origin: "admin_set" });
      await db.doc(`authAccounts/${uidOf(i)}`).set(doc);
      await db.doc(`users/${acctOf(i)}`).set({ accountId: acctOf(i), status: "active" });
    }
  });
});

afterAll(async () => {
  await env?.cleanup();
});

describe("sessionAlive() (9.10.2 C) — shared vectors", () => {
  for (const [i, v] of SESSION_VECTORS.entries()) {
    it(`${v.name} -> ${v.expect === "allow" ? "read allowed" : "read denied"}`, async () => {
      const x = vectorValues(v, NOW);
      const tok = staffTokenOpts(uidOf(i), { authTime: x.authTime, totp: v.accountType === "admin" });
      const db = env.authenticatedContext(uidOf(i), tok).firestore();
      const read = db.doc(`users/${acctOf(i)}`).get();
      if (v.expect === "allow") await assertSucceeds(read);
      else await assertFails(read);
    });
  }

  it("a token refreshed with the same auth_time is refused after the boundary too", async () => {
    // Same auth_time, newer iat (a refreshed ID token): the boundary row above still refuses it.
    const i = SESSION_VECTORS.findIndex((v) => v.name.startsWith("boundary: login in the commit second"));
    const x = vectorValues(SESSION_VECTORS[i], NOW);
    const tok = { ...staffTokenOpts(uidOf(i), { authTime: x.authTime }), iat: Math.floor(Date.now() / 1000) } as never;
    await assertFails(env.authenticatedContext(uidOf(i), tok).firestore().doc(`users/${acctOf(i)}`).get());
  });
});

describe("remembered-device data is functions only", () => {
  it("devices, endRequests, liveRelease and verifiedReleases cannot be read by anyone", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc(`authAccounts/${uidOf(0)}/devices/d1`).set({ secretHash: "x" });
      await db.doc(`authAccounts/${uidOf(0)}/endRequests/r1`).set({ kind: "all" });
      await db.doc("settings/liveRelease").set({ commit: "c" });
      await db.doc("verifiedReleases/c").set({ x: 1 });
    });
    const i = 0;
    const x = vectorValues(SESSION_VECTORS[i], NOW);
    const db = env.authenticatedContext(uidOf(i), staffTokenOpts(uidOf(i), { authTime: x.authTime })).firestore();
    await assertSucceeds(db.doc(`users/${acctOf(i)}`).get());
    for (const p of [`authAccounts/${uidOf(i)}`, `authAccounts/${uidOf(i)}/devices/d1`, `authAccounts/${uidOf(i)}/endRequests/r1`, "settings/liveRelease", "verifiedReleases/c"]) {
      await assertFails(db.doc(p).get());
    }
  });
});

describe("every protected read goes through sessionAlive() (9.10.2 F 2)", () => {
  // One login per reader type; each is read once with a live session and once with its session's key ended.
  const LIVE = nowSec() - 120;
  const READERS = {
    fin: { accountId: "p-finance", accountType: "finance", scopeCode: null },
    adm: { accountId: "p-admin", accountType: "admin", scopeCode: null },
    chair: { accountId: "p-chair", accountType: "chair", scopeCode: "70" },
    dept: { accountId: "p-dept", accountType: "dept", scopeCode: "70.1" },
  } as const;
  type R = keyof typeof READERS;
  const PATHS: [R, string][] = [
    ["fin", "committees/70"], ["chair", "committees/70"], ["chair", "departments/70.1"], ["chair", "itemCodes/70.101"],
    ["fin", "claims/p1"], ["dept", "claims/p1"], ["fin", "claims/p1/files/f"], ["fin", "claims/p1/events/e"],
    ["fin", "claims/p1/private/contact"], ["fin", "claims/p1/finance/duplicateReview"], ["dept", "claims/p1/rounds/1"],
    ["fin", "claims/p1/rounds/1/private/contact"], ["dept", "users/p-dept"], ["adm", "users/p-dept"], ["fin", "payments/x"],
    ["fin", "checkNumbers/1"], ["fin", "roles/finance"], ["adm", "auditLogs/a"], ["fin", "merchantAliases/m"],
  ];
  const uid = (r: R, ended: boolean) => `p-${r}-${ended ? "ended" : "live"}`;

  beforeAll(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      for (const [r, a] of Object.entries(READERS)) {
        for (const ended of [false, true]) {
          await db.doc(`authAccounts/${uid(r as R, ended)}`).set({
            ...a, status: "active", createdFor: "test",
            ...(ended ? { rememberUntil: { [String(LIVE)]: new Date(Date.now() - 60_000) } } : {}),
          });
        }
      }
      const w = (p: string, d: object) => db.doc(p).set(d);
      await w("committees/70", { code: "70" });
      await w("departments/70.1", { code: "70.1", committeeCode: "70" });
      await w("itemCodes/70.101", { code: "70.101", committeeCode: "70" });
      await w("claims/p1", { viewerIds: ["p-dept"], currentAssigneeIds: [] });
      for (const p of ["claims/p1/files/f", "claims/p1/events/e", "claims/p1/private/contact", "claims/p1/finance/duplicateReview",
        "claims/p1/rounds/1/private/contact", "payments/x", "checkNumbers/1", "roles/finance", "auditLogs/a", "merchantAliases/m"]) await w(p, { x: 1 });
      await w("claims/p1/rounds/1", { viewerIds: ["p-dept"] });
      await w("users/p-dept", { accountId: "p-dept" });
    });
  });

  for (const [r, path] of PATHS) {
    it(`${r} reads ${path} only while the session is alive`, async () => {
      const read = (ended: boolean) =>
        env.authenticatedContext(uid(r, ended), staffTokenOpts(uid(r, ended), { authTime: LIVE, totp: r === "adm" })).firestore().doc(path).get();
      await assertSucceeds(read(false));
      if (r === "adm") return; // admins ignore the map (C 2); their boundary rows are in the vectors
      await assertFails(read(true));
    });
  }

  it("non-staff tokens (anonymous / registration-only) never pass staff()", async () => {
    const db = env.authenticatedContext(uid("fin", false), anonTokenOpts()).firestore();
    await assertFails(db.doc("payments/x").get());
    const noEmail = env.authenticatedContext(uid("fin", false), staffTokenOpts(uid("fin", false), { authTime: LIVE, email: null })).firestore();
    await assertFails(noEmail.doc("payments/x").get());
  });
});
