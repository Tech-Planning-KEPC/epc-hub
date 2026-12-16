// 9.10.2 C on the server: requireStaff / getMyAccount with the vectors shared with the rules tests (H), the
// SESSION_JUDGMENT_VERSION guard, and the entry point lists.
import { beforeAll, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { assertSessionJudgmentVersion, judgeSession, requireStaff, SESSION_JUDGMENT_VERSION } from "../../src/lib/session";
import { getMyAccountDef } from "../../src/accounts/login";
import { fakeRequest, resetEmulators, staffToken } from "../helpers";
import { SESSION_VECTORS, vectorValues } from "../../../tests/vectors/sessionVectors";
import * as index from "../../src/index";
import { NON_STAFF_ENTRYPOINTS, STAFF_ENTRYPOINTS } from "../../src/entrypoints";

const NOW = Date.now();
const uidOf = (i: number) => `vec-${i}`;
const acctOf = (i: number) => `vec-acct-${i}`;

function tokenOf(i: number) {
  const v = SESSION_VECTORS[i];
  const x = vectorValues(v, NOW);
  const t = staffToken(uidOf(i), { totp: v.accountType === "admin", authTimeSec: Math.floor(x.authTime) });
  (t.token as Record<string, unknown>).auth_time = x.authTime; // keeps the non-integer row non-integer
  return t;
}

async function reasonOf(p: Promise<unknown>): Promise<{ reason: string; details: Record<string, unknown> } | "allow"> {
  try {
    await p;
    return "allow";
  } catch (e) {
    const details = ((e as { details?: Record<string, unknown> }).details ?? {}) as Record<string, unknown>;
    return { reason: String(details.reason ?? (e as Error).message), details };
  }
}

describe("session judgment vectors (server = rules)", () => {
  beforeAll(async () => {
    await resetEmulators();
    for (const [i, v] of SESSION_VECTORS.entries()) {
      const x = vectorValues(v, NOW);
      const uid = uidOf(i);
      const doc: Record<string, unknown> = {
        accountId: acctOf(i),
        accountType: v.accountType,
        scopeCode: v.accountType === "dept" ? "10.1" : v.accountType === "chair" ? "10" : null,
        status: v.status ?? "active",
        createdFor: "test",
        ...(v.status === "retired" ? { retiredFor: "account_ended" } : {}),
      };
      if (x.rememberUntilMs !== null) doc.rememberUntil = { [x.key]: Timestamp.fromMillis(x.rememberUntilMs) };
      if (x.sessionsEndedAtMs !== null) doc.sessionsEndedAt = Timestamp.fromMillis(x.sessionsEndedAtMs);
      if (v.mustChange) Object.assign(doc, { mustChange: true, origin: "admin_set" });
      await db.doc(`authAccounts/${uid}`).set(doc);
      await db.doc(`users/${acctOf(i)}`).set({
        accountId: acctOf(i),
        authUid: uid,
        accountType: v.accountType,
        scopeCode: doc.scopeCode,
        label: acctOf(i),
        status: "active",
        holderRound: 1,
        holderName: null,
        holderPhone: null,
        openAssignments: 0,
        registrationRequestNo: 1,
        credentialControl: null,
      });
      for (const [n, d] of (v.devices ?? []).entries()) {
        await db.doc(`authAccounts/${uid}/devices/dev-${i}-${n}-xxxxxxxxxx`).set({
          deviceId: `dev-${i}-${n}-xxxxxxxxxx`,
          uid,
          authTimeKey: Number(x.key),
          expiresAt: Timestamp.fromMillis(NOW + d.expiresInMs),
          endedAt: d.endReason ? Timestamp.fromMillis(NOW - 60_000) : null,
          endReason: d.endReason,
        });
      }
    }
  });

  for (const [i, v] of SESSION_VECTORS.entries()) {
    it(`${v.name} -> ${v.expect}`, async () => {
      const got = await reasonOf(requireStaff(fakeRequest({}, tokenOf(i))));
      if (v.expect === "allow") {
        expect(got).toBe("allow");
        const s = await requireStaff(fakeRequest({}, tokenOf(i)));
        const x = vectorValues(v, NOW);
        expect(s.sessionUntilMs).toBe(v.until === "remember" ? x.rememberUntilMs : (Math.floor(x.authTime) + 30 * 86400) * 1000);
        // getMyAccount answers the same sessionUntil and the judged auth_time.
        const me = await getMyAccountDef.handler(fakeRequest({}, tokenOf(i)));
        expect(me.sessionUntil).toBe(s.sessionUntilMs);
        expect(me.authTime).toBe(Math.floor(x.authTime));
        expect(me.features).toEqual({ rememberDevice: "off" });
        expect(typeof me.serverTime).toBe("number");
      } else {
        expect(got).not.toBe("allow");
        expect((got as { reason: string }).reason).toBe(v.expect);
        if (v.expect === "password_change_required") {
          // getMyAccount is one of the two calls a mustChange login may make (9.14.10 A): name only.
          expect(await getMyAccountDef.handler(fakeRequest({}, tokenOf(i)))).toMatchObject({ mustChange: true });
          return;
        }
        // getMyAccount refuses with the same code (and the judged auth_time in the details).
        const g = await reasonOf(getMyAccountDef.handler(fakeRequest({}, tokenOf(i))));
        expect((g as { reason: string }).reason).toBe(v.expect);
        if (v.expect === "login_not_active") expect((g as { details: Record<string, unknown> }).details.retiredFor).toBe("account_ended");
        if (["session_expired", "remember_expired", "session_released"].includes(v.expect) && !v.nonInt) {
          expect((g as { details: Record<string, unknown> }).details.authTime).toBe(vectorValues(v, NOW).authTime);
        }
      }
    });
  }

  it("judgeSession: same order (boundary before the map; admins skip the map)", () => {
    const t = Math.floor(NOW / 1000) - 3600;
    const key = { [String(t)]: Timestamp.fromMillis(NOW + 86400_000) };
    expect(judgeSession({ accountType: "dept", rememberUntil: key }, t, NOW)).toMatchObject({ ok: true, remembered: true });
    expect(judgeSession({ accountType: "admin", rememberUntil: key }, t, NOW)).toMatchObject({ ok: true, remembered: false });
    expect(judgeSession({ accountType: "dept", rememberUntil: key, sessionsEndedAt: Timestamp.fromMillis(t * 1000) }, t, NOW)).toMatchObject({ ok: false, step: 1 });
    expect(judgeSession({ accountType: "dept" }, t + 0.5, NOW)).toMatchObject({ ok: false });
  });
});

describe("SESSION_JUDGMENT_VERSION guard (9.10.2 F)", () => {
  it("refuses a different value; unset is refused in a deployed project, allowed under an emulator or demo-*", () => {
    const v = String(SESSION_JUDGMENT_VERSION);
    const real = { GCLOUD_PROJECT: "epc-claims-prod" };
    expect(() => assertSessionJudgmentVersion({ ...real, SESSION_JUDGMENT_VERSION: v })).not.toThrow();
    expect(() => assertSessionJudgmentVersion({ ...real, SESSION_JUDGMENT_VERSION: String(SESSION_JUDGMENT_VERSION + 1) })).toThrow();
    expect(() => assertSessionJudgmentVersion(real)).toThrow();
    expect(() => assertSessionJudgmentVersion({ ...real, SESSION_JUDGMENT_VERSION: "" })).toThrow();
    expect(() => assertSessionJudgmentVersion({})).toThrow();
    expect(() => assertSessionJudgmentVersion({ GCLOUD_PROJECT: "demo-epc" })).not.toThrow();
    expect(() => assertSessionJudgmentVersion({ ...real, FUNCTIONS_EMULATOR: "true" })).not.toThrow();
    expect(() => assertSessionJudgmentVersion({ ...real, FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" })).not.toThrow();
    // A wrong value is refused even under an emulator.
    expect(() => assertSessionJudgmentVersion({ GCLOUD_PROJECT: "demo-epc", SESSION_JUDGMENT_VERSION: "0" })).toThrow();
  });
});

describe("entry point lists (9.10.2 F 2)", () => {
  it("every export of the entry point is in exactly one list; callables taking staff sessions are staff entries", () => {
    const exported = Object.keys(index).sort();
    const staff = new Set(STAFF_ENTRYPOINTS);
    const non = new Set(NON_STAFF_ENTRYPOINTS);
    for (const c of exported) expect([c, staff.has(c) !== non.has(c)]).toEqual([c, true]);
    expect([...staff, ...non].sort()).toEqual(exported);
    // Every export is a deployable function; every staff entry is a callable.
    for (const c of exported) expect([c, typeof (index as Record<string, unknown>)[c]]).toEqual([c, "function"]);
    for (const c of staff) expect([c, !!(index as any)[c]?.__endpoint?.callableTrigger]).toEqual([c, true]);
    expect(Number.isInteger(SESSION_JUDGMENT_VERSION)).toBe(true);
    for (const n of ["rememberDevice", "rebindDevice", "releaseDevices", "listRememberedDevices", "adminReleaseDevices", "getMyAccount", "approveClaim"]) {
      expect(staff.has(n)).toBe(true);
    }
  });
});
