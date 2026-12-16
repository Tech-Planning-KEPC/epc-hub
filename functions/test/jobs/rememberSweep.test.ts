// 9.10.2 F nightlySweep parts of 로그인 기기 기억: device expiry, rememberUntil cleanup, deletion of ended devices and
// end requests after 30 days, and the liveRelease drift check (fake inspector; no GCP calls).
import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { checkLiveRelease, removableKey, runRememberSweep, type LiveReleaseInspector, type TrafficTarget } from "../../src/accounts/rememberSweep";
import { STAFF_ENTRYPOINTS } from "../../src/entrypoints";
import { pacificDate } from "../../src/shared/time";
import { resetEmulators } from "../helpers";

const DAY_MS = 86400_000;
const NOW = Date.now();
const nowSec = Math.floor(NOW / 1000);
const ts = (ms: number) => Timestamp.fromMillis(ms);

async function seedLogin(uid: string, extra: Record<string, unknown> = {}) {
  await db.doc(`authAccounts/${uid}`).set({ accountId: `acct-${uid}`, accountType: "dept", scopeCode: "10.1", status: "active", createdFor: "test", ...extra });
}
async function seedDevice(uid: string, id: string, d: Record<string, unknown>) {
  await db.doc(`authAccounts/${uid}/devices/${id}`).set({ deviceId: id, uid, secretHash: "h", requestKey: "k", label: null, lastDay: null, createdAt: ts(NOW - 40 * DAY_MS), authTimeKey: 1, endedAt: null, endReason: null, ...d });
}
const dev = async (uid: string, id: string) => (await db.doc(`authAccounts/${uid}/devices/${id}`).get()).data();

beforeEach(async () => {
  await resetEmulators();
});

describe("runRememberSweep", () => {
  it("expires devices past their last day (not active ones), cleans keys, deletes old devices and end requests", async () => {
    const old = nowSec - 40 * 86400; // 30-day judgment over
    const recent = nowSec - 3600; // 30-day judgment still running
    const boundaryKey = nowSec - 7200;
    await seedLogin("u1", {
      rememberUntil: {
        [String(old)]: ts(NOW - 60_000), // passed and 30 days over -> removed
        [String(recent)]: ts(NOW - 60_000), // end mark within 30 days -> stays (removing it would revive the session)
        [String(boundaryKey)]: ts(NOW + 10 * DAY_MS), // invalid by C 1 -> removed
        [String(nowSec - 60)]: ts(NOW + 10 * DAY_MS), // valid key -> stays
      },
      sessionsEndedAt: ts((boundaryKey + 1) * 1000),
    });
    await seedDevice("u1", "past-expiry", { expiresAt: ts(NOW - 1000), authTimeKey: old });
    await seedDevice("u1", "active", { expiresAt: ts(NOW + DAY_MS), authTimeKey: nowSec - 60 });
    await seedDevice("u1", "ended-old", { expiresAt: ts(NOW + DAY_MS), endedAt: ts(NOW - 31 * DAY_MS), endReason: "released" });
    await seedDevice("u1", "cancel-old", { expiresAt: null, authTimeKey: null, endedAt: ts(NOW - 31 * DAY_MS), endReason: "register_cancelled" });
    await seedDevice("u1", "ended-new", { expiresAt: ts(NOW + DAY_MS), endedAt: ts(NOW - 29 * DAY_MS), endReason: "released" });
    for (const [id, state, age] of [["r-old-done", "done", 31], ["r-old-issued", "issued", 31], ["r-new", "issued", 1]] as const) {
      await db.doc(`authAccounts/u1/endRequests/${id}`).set({ kind: "all", state, issuedAt: ts(NOW - age * DAY_MS) });
    }

    const r = await runRememberSweep(NOW);
    expect(r).toMatchObject({ devicesExpired: 1, keysRemoved: 2, devicesDeleted: 2, endRequestsDeleted: 2, failed: 0 });
    expect(await dev("u1", "past-expiry")).toMatchObject({ endReason: "expired" });
    expect(await dev("u1", "active")).toMatchObject({ endedAt: null });
    expect(await dev("u1", "ended-old")).toBeUndefined();
    expect(await dev("u1", "cancel-old")).toBeUndefined();
    expect(await dev("u1", "ended-new")).toBeTruthy();
    const keys = Object.keys((await db.doc("authAccounts/u1").get()).get("rememberUntil")).sort();
    expect(keys).toEqual([String(recent), String(nowSec - 60)].sort());
    const reqs = (await db.collection("authAccounts/u1/endRequests").get()).docs.map((d) => d.id);
    expect(reqs).toEqual(["r-new"]);
    // A second run finds nothing more.
    expect(await runRememberSweep(NOW)).toMatchObject({ devicesExpired: 0, keysRemoved: 0, devicesDeleted: 0, endRequestsDeleted: 0 });
  });

  it("removableKey follows F", () => {
    expect(removableKey(String(nowSec - 31 * 86400), ts(NOW - 1), null, NOW)).toBe(true);
    expect(removableKey(String(nowSec - 31 * 86400), ts(NOW + 1000), null, NOW)).toBe(false); // remembered, still valid
    expect(removableKey(String(nowSec - 3600), ts(NOW - 1), null, NOW)).toBe(false); // end mark within 30 days
    expect(removableKey(String(nowSec - 3600), ts(NOW + 1000), (nowSec - 3600) * 1000 - 2000, NOW)).toBe(true); // boundary: equal is invalid
    expect(removableKey(String(nowSec - 3600), ts(NOW + 1000), (nowSec - 3600) * 1000 - 2001, NOW)).toBe(false);
  });

  it("an ended device keeps its end reason (never re-marked expired)", async () => {
    await seedLogin("u2");
    await seedDevice("u2", "d", { expiresAt: ts(NOW + DAY_MS) });
    await db.doc("authAccounts/u2/devices/d").update({ endedAt: ts(NOW), endReason: "released" });
    const r = await runRememberSweep(NOW + 2 * DAY_MS);
    expect(r.devicesExpired).toBe(0);
    expect(await dev("u2", "d")).toMatchObject({ endReason: "released" });
  });
});

describe("liveRelease drift check (9.10.2 F ③)", () => {
  const revisions = Object.fromEntries(STAFF_ENTRYPOINTS.map((n) => [n, `${n.toLowerCase()}-00007-abc`]));
  const live = { commit: "abc123", sourceTreeSha256: "s", revisions, rulesRelease: { ruleset: "projects/p/rulesets/r1", updateTime: "2026-12-01T00:00:00Z" } };
  const fake = (over: Partial<Record<string, TrafficTarget[]>> = {}, rules = live.rulesRelease): LiveReleaseInspector => ({
    async functionTraffic(fn) {
      return over[fn] ?? [{ revision: `projects/p/locations/us-west1/services/${fn}/revisions/${revisions[fn]}`, percent: 100, tag: null }];
    },
    async rulesRelease() {
      return rules;
    },
  });
  const alertDoc = (key: string) => db.doc(`mailEvents/alert:live_release_drift:${key}`).get();

  it("without liveRelease: skipped (first production deploy); after the feature was opened: alert", async () => {
    expect(await checkLiveRelease(NOW, fake())).toEqual({ skipped: "no_live_release", mismatches: [] });
    await db.doc("settings/features").set({ rememberDevice: "on", rememberDeviceOpenedAt: Timestamp.now() });
    expect(await checkLiveRelease(NOW, fake())).toEqual({ mismatches: ["live_release_missing"] });
    expect((await alertDoc(`missing:${pacificDate(new Date(NOW))}`)).exists).toBe(true);
  });

  it("matching traffic and rules: no mismatch; no inspector: skipped", async () => {
    await db.doc("settings/liveRelease").set(live);
    expect(await checkLiveRelease(NOW, fake())).toEqual({ mismatches: [] });
    expect(await checkLiveRelease(NOW, null)).toEqual({ skipped: "no_inspector", mismatches: [] });
  });

  it("finds split traffic, a tagged old revision, a missing entry point and another rules release; alerts once a day", async () => {
    const { approveClaim: _drop, ...rest } = revisions;
    await db.doc("settings/liveRelease").set({ ...live, revisions: rest });
    const r = await checkLiveRelease(
      NOW,
      fake(
        {
          getMyAccount: [
            { revision: revisions.getMyAccount, percent: 90 },
            { revision: "getmyaccount-00006-old", percent: 10 },
          ],
          rememberDevice: [
            { revision: revisions.rememberDevice, percent: 100 },
            { revision: "rememberdevice-00005-old", percent: 0, tag: "canary" },
          ],
        },
        { ruleset: "projects/p/rulesets/r0", updateTime: "2026-11-01T00:00:00Z" },
      ),
    );
    const joined = r.mismatches.join("\n");
    expect(joined).toContain("getMyAccount: traffic");
    expect(joined).toContain("rememberDevice: tagged revisions rememberdevice-00005-old");
    expect(joined).toContain("approveClaim: not in liveRelease");
    expect(joined).toContain("rules: projects/p/rulesets/r0");
    expect((await alertDoc(`drift:${pacificDate(new Date(NOW))}`)).exists).toBe(true);
  });
});
