// 9.10.2 로그인 기기 기억 (1.26, Q74): D1 rememberDevice, D2 rebindDevice, D3 releaseDevices (items, undo_register,
// all), D5 listRememberedDevices, D6 adminReleaseDevices, the feature switch (F), retirement (E) and the deletion of a
// retired login with its subcollections. Response codes: design 9.10.2 G.
import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { sha256Hex } from "../../src/lib/links";
import { requireStaff } from "../../src/lib/session";
import { addDays, pacificDate, pacificMidnightMs } from "../../src/shared/time";
import {
  adminReleaseDevicesDef,
  listRememberedDevicesDef,
  rebindDeviceDef,
  releaseDevicesDef,
  rememberDeviceDef,
} from "../../src/accounts/rememberFns";
import {
  deleteLoginAccountTree,
  endAllSessionsForUid,
  endRequestRef,
  expiryFor,
  readRememberSwitch,
  readRememberSwitchForDisplay,
} from "../../src/accounts/remember";
import * as entry from "../../src/index";
import { getLoginStageDef, getMyAccountDef } from "../../src/accounts/login";
import { resetAccountsDef } from "../../src/accounts/reset";
import { adminGetAccountDef, adminListAccountsDef } from "../../src/accounts/admin";
import { getCommitteeDepartmentsDef } from "../../src/claims/redirect";
import { adminQuarantineAccountDef } from "../../src/accounts/lifecycle";
import { fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import { authAccount, expectReason, noAuthReq, rid, seedOrg, staffReq, user } from "./util";

const nowSec = () => Math.floor(Date.now() / 1000);
const DAY = 86400;
const dev = (n: number | string) => `device-${n}`.padEnd(22, "x");
const secret = (n: number | string) => `secret-${n}`.padEnd(43, "s");
const hashOf = (n: number | string) => sha256Hex(secret(n));
const rkey = (n: number | string) => `rk-${n}-abcdefgh`;
const lastDayFor = (authTime: number, days = 90) => addDays(pacificDate(new Date(authTime * 1000)), days);

async function setSwitch(v: "off" | "on" | "paused" | null, opened = false) {
  await db.doc("settings/features").set({ rememberDevice: v, ...(opened ? { rememberDeviceOpenedAt: Timestamp.now() } : {}) });
}

/** Rejection details (reason + extras such as sessionUntil). */
async function errOf(p: Promise<unknown>): Promise<Record<string, any>> {
  try {
    await p;
  } catch (e) {
    return { code: (e as any).code, ...((e as any).details ?? {}) };
  }
  throw new Error("expected a rejection");
}

const req = <T>(data: T, uid: string, authTimeSec: number, totp = false) => fakeRequest(data, staffToken(uid, { authTimeSec, totp }));

function remember(uid: string, at: number, n: number | string, extra: Record<string, unknown> = {}) {
  return rememberDeviceDef.handler(
    req({ deviceId: dev(n), secretHash: hashOf(n), requestKey: rkey(n), lastDay: lastDayFor(at), label: "iPhone · Safari", ...extra }, uid, at),
  );
}
const rebind = (uid: string, at: number, n: number | string, fromAuthTime: number) =>
  rebindDeviceDef.handler(req({ deviceId: dev(n), secret: secret(n), fromAuthTime }, uid, at));
const release = (uid: string, at: number, items: { deviceId: string; expectAuthTime?: number }[], reason?: string) =>
  releaseDevicesDef.handler(req({ items, ...(reason ? { reason } : {}) }, uid, at));
const device = async (uid: string, n: number | string) => (await db.doc(`authAccounts/${uid}/devices/${dev(n)}`).get()).data() as any;
const keys = async (uid: string) => ((await authAccount(uid)).rememberUntil ?? {}) as Record<string, Timestamp>;
const alive = (uid: string, at: number) => requireStaff(req({}, uid, at));

beforeEach(async () => {
  await resetEmulators();
  await setSwitch("on");
});

describe("feature switch reads (F)", () => {
  it("a read error propagates in a transaction and from the gate read; only the display read counts it as off", async () => {
    await setSwitch("on");
    const boom = Object.assign(new Error("transient"), { code: 14 });
    const failingTx = { get: async () => Promise.reject(boom) } as unknown as FirebaseFirestore.Transaction;
    await expect(readRememberSwitch(failingTx)).rejects.toBe(boom);
    await expect(db.runTransaction((tx) => readRememberSwitch(tx))).resolves.toBe("on");
    const ref = db.doc("settings/features");
    const proto = Object.getPrototypeOf(ref);
    const orig = proto.get;
    proto.get = async function () {
      throw boom;
    };
    try {
      await expect(readRememberSwitch()).rejects.toBe(boom);
      await expect(readRememberSwitchForDisplay()).resolves.toBe("off");
    } finally {
      proto.get = orig;
    }
    await expect(readRememberSwitchForDisplay()).resolves.toBe("on");
  });
});

describe("D1 rememberDevice", () => {
  it("registers: device doc (hash only), key = expiry, sessionUntil = expiry, audit without label or secret", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 10;
    const r = await remember(uid, at, 1);
    const exp = pacificMidnightMs(addDays(lastDayFor(at), 1));
    expect(r).toEqual({ expiresAt: exp, authTimeKey: at, sessionUntil: exp });
    const d = await device(uid, 1);
    expect(d).toMatchObject({ secretHash: hashOf(1), requestKey: rkey(1), authTimeKey: at, endedAt: null, endReason: null, label: "iPhone · Safari" });
    expect(JSON.stringify(d)).not.toContain(secret(1));
    expect((await keys(uid))[String(at)].toMillis()).toBe(exp);
    expect((await alive(uid, at)).sessionUntilMs).toBe(exp);
    const me = await getMyAccountDef.handler(req({}, uid, at));
    expect(me).toMatchObject({ sessionUntil: exp, authTime: at, features: { rememberDevice: "on" } });
    const audit = (await db.collection("auditLogs").where("action", "==", "remember_register").get()).docs.map((x) => x.data());
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toContain("Safari");
    expect(JSON.stringify(audit[0])).not.toContain(hashOf(1));
    expect(audit[0].details).toMatchObject({ deviceId: dev(1), lastDay: lastDayFor(at) });
  });

  it("label is cut to 40 characters by the server", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 10;
    await remember(uid, at, 1, { label: "가".repeat(60) });
    expect((await device(uid, 1)).label).toBe("가".repeat(40));
  });

  it("last day range: tomorrow .. today + 365 of the login's church date; otherwise last_day_out_of_range with sessionUntil", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 10;
    const today = pacificDate(new Date(at * 1000));
    for (const bad of [today, addDays(today, 366), "2026-02-30", "garbage"]) {
      const e = await errOf(remember(uid, at, 1, { lastDay: bad }));
      expect(e.reason).toBe("last_day_out_of_range");
      expect(e.sessionUntil).toBe((at + 30 * DAY) * 1000);
    }
    await expect(remember(uid, at, 1, { lastDay: addDays(today, 1) })).resolves.toMatchObject({ authTimeKey: at });
    const at2 = at - 1;
    const r = await remember(uid, at2, 2, { lastDay: addDays(pacificDate(new Date(at2 * 1000)), 365) });
    // Never more than auth_time + 366 days.
    expect(r.expiresAt).toBeLessThanOrEqual((at2 + 366 * DAY) * 1000);
  });

  it("expiry: next day 00:00 Pacific, cut to auth_time + 366 days (DST, leap year, login just before midnight)", () => {
    // Login 2027-03-13 23:59:30 PST (UTC-8); DST starts 2027-03-14.
    const at = Math.floor(Date.UTC(2027, 2, 14, 7, 59, 30) / 1000);
    expect(pacificDate(new Date(at * 1000))).toBe("2027-03-13");
    expect(expiryFor(at, "2027-03-14")).toBe(Date.UTC(2027, 2, 15, 7, 0, 0)); // 00:00 PDT = 07:00 UTC
    // Leap year: 2028-02-29 is a valid last day.
    expect(expiryFor(at, "2028-02-29")).toBe(Math.min(Date.UTC(2028, 2, 1, 8, 0, 0), (at + 366 * DAY) * 1000));
    // Last day = today + 365 can pass auth_time + 366 days across a DST change: login 2027-11-06 00:10 PDT, expiry
    // would be 2028-11-06 00:00 PST (08:00 UTC) but the cap is 2028-11-06 07:10 UTC.
    const early = Math.floor(Date.UTC(2027, 10, 6, 7, 10, 0) / 1000);
    expect(pacificDate(new Date(early * 1000))).toBe("2027-11-06");
    const lastDay = addDays("2027-11-06", 365);
    expect(pacificMidnightMs(addDays(lastDay, 1))).toBeGreaterThan((early + 366 * DAY) * 1000);
    expect(expiryFor(early, lastDay)).toBe((early + 366 * DAY) * 1000);
    // Login 30 s before midnight, last day = tomorrow: expiry is the day after tomorrow 00:00 (a little over 24 h).
    const late = Math.floor(Date.UTC(2027, 0, 1, 7, 59, 30) / 1000); // 2026-12-31 23:59:30 PST
    expect(expiryFor(late, "2027-01-01")).toBe(Date.UTC(2027, 0, 2, 8, 0, 0));
  });

  it("admins are refused (remember_not_allowed) and keep the 30-day session", async () => {
    const uid = await seedActiveAccount("admin-a", "admin", null);
    const at = nowSec() - 10;
    const e = await errOf(rememberDeviceDef.handler(req({ deviceId: dev(1), secretHash: hashOf(1), requestKey: rkey(1), lastDay: lastDayFor(at) }, uid, at, true)));
    expect(e).toMatchObject({ reason: "remember_not_allowed", sessionUntil: (at + 30 * DAY) * 1000 });
    expect(await device(uid, 1)).toBeUndefined();
  });

  it("needs a sign-in within 5 minutes (reauth_required), but a retry of a committed registration is answered later", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const old = nowSec() - 400;
    expect((await errOf(remember(uid, old, 1))).reason).toBe("reauth_required");
    const at = nowSec() - 10;
    const first = await remember(uid, at, 2);
    // Response lost; the next boot (5 minutes later) resends the same arguments with the same session.
    const t = staffToken(uid, { authTimeSec: at });
    const again = await rememberDeviceDef.handler(
      fakeRequest({ deviceId: dev(2), secretHash: hashOf(2), requestKey: rkey(2), lastDay: lastDayFor(at), label: "x" }, t),
    );
    expect(again).toEqual(first);
    expect((await db.collection(`authAccounts/${uid}/devices`).get()).size).toBe(1);
  });

  it("switch off / paused: remember_disabled (no write); paused still returns a committed registration", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 10;
    await setSwitch("off");
    expect(await errOf(remember(uid, at, 1))).toMatchObject({ reason: "remember_disabled", sessionUntil: (at + 30 * DAY) * 1000 });
    await setSwitch("on");
    const r = await remember(uid, at, 2);
    await setSwitch("paused");
    await expect(remember(uid, at, 2)).resolves.toEqual(r);
    expect((await errOf(remember(uid, at - 1, 3))).reason).toBe("remember_disabled");
    // Once opened, `off` acts as paused.
    await setSwitch("off", true);
    await expect(remember(uid, at, 2)).resolves.toEqual(r);
    expect((await errOf(remember(uid, at - 2, 4))).reason).toBe("remember_disabled");
    expect(await device(uid, 1)).toBeUndefined();
  });

  it("getLoginStage tells the screen whether the date field is shown (on only)", async () => {
    await setSwitch("on");
    expect(await getLoginStageDef.handler(noAuthReq({ loginId: "nobody@kepc.org" }))).toMatchObject({ rememberEnabled: true });
    await setSwitch("paused");
    expect(await getLoginStageDef.handler(noAuthReq({ loginId: "nobody@kepc.org" }))).toMatchObject({ rememberEnabled: false });
  });

  it("key conflicts: a same-second key or end mark -> remember_conflict with that session's judgment", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 10;
    const r = await remember(uid, at, 1);
    // Another device of a same-second session (same auth_time key).
    const e = await errOf(remember(uid, at, 2));
    expect(e).toMatchObject({ reason: "remember_conflict", sessionUntil: r.expiresAt });
    // End mark on the key: the session itself is refused (C), so the refusal code comes instead.
    await release(uid, at, [{ deviceId: dev(1) }]);
    expect((await errOf(remember(uid, at, 3))).reason).toBe("session_released");
    // Same deviceId with other arguments: remember_conflict (active) / device_ended (ended).
    const at2 = at - 5;
    await remember(uid, at2, 4);
    expect((await errOf(remember(uid, at2 - 1, 4, { requestKey: rkey("other") }))).reason).toBe("remember_conflict");
  });

  it("the 11th device replaces the oldest active one (end mark on its key, signal)", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const base = nowSec() - 20;
    for (let i = 0; i < 10; i++) await remember(uid, base - i, i);
    const before = (await user("dept-a")).sessionsChangedAt;
    expect(before).toBeUndefined();
    await remember(uid, base + 5, 10);
    const replaced = await device(uid, 0);
    expect(replaced).toMatchObject({ endReason: "replaced" });
    expect((await keys(uid))[String(base)].toMillis()).toBeLessThanOrEqual(Date.now());
    expect((await user("dept-a")).sessionsChangedAt).toBeTruthy();
    await expectReason(alive(uid, base), "session_released");
    const list = await listRememberedDevicesDef.handler(req({}, uid, base + 5));
    expect(list.devices).toHaveLength(10);
    expect(list.devices.find((d: any) => d.deviceId === dev(10))).toMatchObject({ current: true });
    expect(JSON.stringify(list)).not.toContain(hashOf(10));
  });

  it("a release that arrives before the registration leaves a cancel mark; the late D1 is device_ended", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 10;
    const r = await release(uid, at, [{ deviceId: dev(1) }]);
    expect(r.results).toEqual([{ deviceId: dev(1), result: "cancel_marked" }]);
    expect((await device(uid, 1)).endReason).toBe("register_cancelled");
    expect((await errOf(remember(uid, at, 1))).reason).toBe("device_ended");
    expect(await keys(uid)).toEqual({});
  });
});

describe("D3 undo_register", () => {
  it("deletes the key (no end mark): the session goes back to 30 days; the device ends as register_cancelled", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 10;
    await remember(uid, at, 1);
    const r = await release(uid, at, [{ deviceId: dev(1) }], "undo_register");
    expect(r).toEqual({ result: "ok", sessionUntil: (at + 30 * DAY) * 1000 });
    expect(await keys(uid)).toEqual({});
    expect((await device(uid, 1)).endReason).toBe("register_cancelled");
    expect((await alive(uid, at)).sessionUntilMs).toBe((at + 30 * DAY) * 1000);
    // Again: the device has ended.
    expect(await release(uid, at, [{ deviceId: dev(1) }], "undo_register")).toMatchObject({ result: "device_ended" });
  });

  it("a released device answers device_ended and the session stays refused", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 10;
    await remember(uid, at, 1);
    const later = at + 5;
    // From another session of the same uid (the end mark refuses `at` afterwards).
    await release(uid, later, [{ deviceId: dev(1) }]);
    expect(await release(uid, later, [{ deviceId: dev(1) }], "undo_register")).toMatchObject({ result: "device_ended" });
    await expectReason(alive(uid, at), "session_released");
  });

  it("a device rebound to another auth_time answers remember_conflict with its key; unknown device -> cancel mark + ok", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 30;
    await remember(uid, at, 1);
    const at2 = at + 10;
    await rebind(uid, at2, 1, at);
    expect(await release(uid, at2 + 5, [{ deviceId: dev(1) }], "undo_register")).toMatchObject({ result: "remember_conflict", authTimeKey: at2 });
    expect(await release(uid, at2, [{ deviceId: dev(9) }], "undo_register")).toMatchObject({ result: "ok" });
    expect((await device(uid, 9)).endReason).toBe("register_cancelled");
    expect((await errOf(release(uid, at2, [{ deviceId: dev(1) }, { deviceId: dev(2) }], "undo_register"))).reason).toBe("undo_single_item");
  });
});

describe("D2 rebindDevice", () => {
  it("moves the device forward to the re-auth's auth_time with the same expiry; the previous key gets an end mark; signal", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 60;
    const r = await remember(uid, at, 1);
    const at2 = nowSec() - 5;
    const b = await rebind(uid, at2, 1, at);
    expect(b).toEqual({ expiresAt: r.expiresAt, authTimeKey: at2, sessionUntil: r.expiresAt });
    const k = await keys(uid);
    expect(k[String(at2)].toMillis()).toBe(r.expiresAt);
    expect(k[String(at)].toMillis()).toBeLessThanOrEqual(Date.now());
    expect((await device(uid, 1)).authTimeKey).toBe(at2);
    expect((await user("dept-a")).sessionsChangedAt).toBeTruthy();
    await expectReason(alive(uid, at), "session_released");
    // A retry (lost response, two tabs) answers success without writing.
    await expect(rebind(uid, at2, 1, at)).resolves.toEqual(b);
  });

  it("device_mismatch: no doc, wrong secret, another uid's device", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const other = await seedActiveAccount("dept-b", "dept", "10.2");
    const at = nowSec() - 60;
    await remember(uid, at, 1);
    const at2 = nowSec() - 5;
    expect((await errOf(rebind(uid, at2, 2, at))).reason).toBe("device_mismatch");
    expect((await errOf(rebindDeviceDef.handler(req({ deviceId: dev(1), secret: secret("wrong"), fromAuthTime: at }, uid, at2)))).reason).toBe("device_mismatch");
    expect((await errOf(rebind(other, at2, 1, at))).reason).toBe("device_mismatch");
  });

  it("two re-auth requests arriving in reverse order: the late (older) one is rebind_stale and writes nothing", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 120;
    await remember(uid, at, 1);
    const mid = nowSec() - 60;
    const newest = nowSec() - 5;
    await rebind(uid, newest, 1, at);
    const before = await keys(uid);
    const e = await errOf(rebind(uid, mid, 1, at));
    expect(e).toMatchObject({ reason: "rebind_stale", authTimeKey: newest });
    expect(await keys(uid)).toEqual(before);
    expect((await alive(uid, newest)).sessionUntilMs).toBe((await device(uid, 1)).expiresAt.toMillis());
    // fromAuthTime that does not match the device's key -> rebind_stale with the current key.
    expect(await errOf(rebind(uid, nowSec() - 1, 1, at))).toMatchObject({ reason: "rebind_stale", authTimeKey: newest });
  });

  it("a committed rebind is recovered by the next boot after 5 minutes (no release)", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 900;
    await db.doc(`authAccounts/${uid}`).set({ rememberUntil: { [String(at)]: Timestamp.fromMillis(Date.now() + 10 * DAY * 1000) } }, { merge: true });
    await db.doc(`authAccounts/${uid}/devices/${dev(1)}`).set({
      deviceId: dev(1), uid, secretHash: hashOf(1), requestKey: rkey(1), label: null, lastDay: null,
      createdAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 10 * DAY * 1000), authTimeKey: at, endedAt: null, endReason: null,
    });
    const at2 = nowSec() - 400; // re-auth 6+ minutes ago
    expect((await errOf(rebind(uid, at2, 1, at))).reason).toBe("reauth_required");
    // Commit it as if an earlier (lost) call had done it, then retry after 5 minutes: success without writing.
    const at3 = nowSec() - 200;
    await rebind(uid, at3, 1, at);
    await db.doc(`authAccounts/${uid}/devices/${dev(1)}`).update({ authTimeKey: at2 });
    await db.doc(`authAccounts/${uid}`).update({ [`rememberUntil.${at2}`]: Timestamp.fromMillis(Date.now() + 10 * DAY * 1000) });
    await expect(rebind(uid, at2, 1, at)).resolves.toMatchObject({ authTimeKey: at2 });
    expect((await device(uid, 1)).endedAt).toBeNull();
  });

  it("device_ended for a released device and for one past its expiry before the sweep; paused -> remember_disabled", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 60;
    await remember(uid, at, 1);
    await remember(uid, at - 1, 2);
    await release(uid, at + 1, [{ deviceId: dev(1) }]);
    expect((await errOf(rebind(uid, nowSec() - 5, 1, at))).reason).toBe("device_ended");
    await db.doc(`authAccounts/${uid}/devices/${dev(2)}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    expect((await errOf(rebind(uid, nowSec() - 5, 2, at - 1))).reason).toBe("device_ended");
    await remember(uid, at - 2, 3);
    await setSwitch("paused");
    expect((await errOf(rebind(uid, nowSec() - 4, 3, at - 2))).reason).toBe("remember_disabled");
  });

  it("two concurrent rebinds of the same move are harmless", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 60;
    await remember(uid, at, 1);
    const at2 = nowSec() - 5;
    const rs = await Promise.allSettled([rebind(uid, at2, 1, at), rebind(uid, at2, 1, at)]);
    expect(rs.every((r) => r.status === "fulfilled")).toBe(true);
    expect((await device(uid, 1)).authTimeKey).toBe(at2);
  });
});

describe("D3 releaseDevices (items)", () => {
  it("at most 10 items (11 refused), duplicates removed, other uid's device not_mine, reason checked", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const other = await seedActiveAccount("dept-b", "dept", "10.2");
    const at = nowSec() - 30;
    await remember(uid, at, 1);
    await remember(other, at, 2);
    const eleven = Array.from({ length: 11 }, (_, i) => ({ deviceId: dev(`x${i}`) }));
    expect((await errOf(release(uid, at, eleven))).code).toBe("invalid-argument");
    expect((await errOf(release(uid, at, [{ deviceId: dev(1) }], "bogus"))).code).toBe("invalid-argument");
    const r = await release(uid, at + 1, [{ deviceId: dev(1) }, { deviceId: dev(1) }, { deviceId: dev(2) }]);
    expect(r.results).toEqual([
      { deviceId: dev(1), result: "ended" },
      { deviceId: dev(2), result: "not_mine" },
    ]);
    expect((await device(other, 2)).endedAt).toBeNull();
    expect((await device(uid, 1)).endReason).toBe("released");
    expect((await keys(uid))[String(at)].toMillis()).toBeLessThanOrEqual(Date.now());
    expect((await user("dept-a")).sessionsChangedAt).toBeTruthy();
    // Sending the same release again is harmless.
    expect((await release(uid, at + 1, [{ deviceId: dev(1) }])).results).toEqual([{ deviceId: dev(1), result: "already_ended" }]);
    expect((await db.collection("auditLogs").where("action", "==", "remember_release").get()).size).toBe(1);
  });

  it("releasing the current device: the response says the session ended (sessionUntil null)", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 30;
    await remember(uid, at, 1);
    const r = await release(uid, at, [{ deviceId: dev(1) }]);
    expect(r).toEqual({ results: [{ deviceId: dev(1), result: "ended" }], sessionUntil: null });
    await expectReason(alive(uid, at), "session_released");
    const me = await errOf(getMyAccountDef.handler(req({}, uid, at)));
    expect(me).toMatchObject({ reason: "session_released", authTime: at });
  });

  it("expected key: a device moved to another key is `moved` (no write); user items end without one; logout keeps newer keys", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 120;
    await remember(uid, at, 1);
    const at2 = nowSec() - 5;
    await rebind(uid, at2, 1, at);
    // A late cleanup / logout with the old expected key does not end the device now bound to the newer session.
    const r = await release(uid, at2, [{ deviceId: dev(1), expectAuthTime: at }], "logout");
    expect(r.results).toEqual([{ deviceId: dev(1), result: "moved", authTimeKey: at2 }]);
    expect((await device(uid, 1)).endedAt).toBeNull();
    expect((await alive(uid, at2)).sessionUntilMs).toBeGreaterThan(Date.now());
    // The `moved` key is the current session's: the undo branch removes only the key, the session stays (30 days).
    expect(await release(uid, at2, [{ deviceId: dev(1) }], "undo_register")).toMatchObject({ result: "ok", sessionUntil: (at2 + 30 * DAY) * 1000 });
    expect((await alive(uid, at2)).sessionUntilMs).toBe((at2 + 30 * DAY) * 1000);
    // A `user` item (no expected key) ends the device whatever its key.
    await remember(uid, at2 - 1, 3);
    expect((await release(uid, at2, [{ deviceId: dev(3) }])).results).toEqual([{ deviceId: dev(3), result: "ended" }]);
    // The logout audit name.
    await remember(uid, at2 - 2, 4);
    await release(uid, at2, [{ deviceId: dev(4), expectAuthTime: at2 - 2 }], "logout");
    expect((await device(uid, 4)).endReason).toBe("logout");
    expect((await db.collection("auditLogs").where("action", "==", "remember_logout_release").get()).size).toBe(1);
  });

  it("one call is one transaction: a refused session changes nothing", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 30;
    await remember(uid, at, 1);
    const ancient = nowSec() - 31 * DAY;
    await expectReason(release(uid, ancient, [{ deviceId: dev(1) }, { deviceId: dev(2) }]), "session_expired");
    expect((await device(uid, 1)).endedAt).toBeNull();
    expect(await device(uid, 2)).toBeUndefined();
  });

  it("switch off: releaseDevices, listRememberedDevices and adminReleaseDevices answer remember_disabled; paused works", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const admin = await seedActiveAccount("admin-a", "admin", null);
    const at = nowSec() - 30;
    await remember(uid, at, 1);
    await setSwitch("off");
    expect((await errOf(release(uid, at, [{ deviceId: dev(1) }]))).reason).toBe("remember_disabled");
    expect((await errOf(release(uid, at, [{ deviceId: dev(1) }], "undo_register"))).reason).toBe("remember_disabled");
    expect((await errOf(releaseDevicesDef.handler(req({ all: true, prepare: true, requestId: rid() }, uid, at)))).reason).toBe("remember_disabled");
    expect((await errOf(listRememberedDevicesDef.handler(req({}, uid, at)))).reason).toBe("remember_disabled");
    const ad = { prepare: true, accountId: "dept-a", expectAuthUid: uid, requestId: rid(), reason: "lost phone" };
    expect((await errOf(adminReleaseDevicesDef.handler(req(ad, admin, nowSec() - 5, true))))).toMatchObject({ reason: "remember_disabled" });
    expect((await device(uid, 1)).endedAt).toBeNull();
    // Judgment keeps applying (the key still decides).
    expect((await alive(uid, at)).sessionUntilMs).toBe((await device(uid, 1)).expiresAt.toMillis());
    await setSwitch("paused");
    expect((await listRememberedDevicesDef.handler(req({}, uid, at))).devices).toHaveLength(1);
    expect((await release(uid, at + 1, [{ deviceId: dev(1) }])).results[0].result).toBe("ended");
  });
});

describe("D3 all (every session of this login)", () => {
  async function prepareAll(uid: string, at: number, requestId: string) {
    return releaseDevicesDef.handler(req({ all: true, prepare: true, requestId }, uid, at));
  }
  const execAll = (uid: string, at: number, requestId: string) => releaseDevicesDef.handler(req({ all: true, requestId }, uid, at));

  it("prepare ends nothing; execute ends every device and sets the boundary to the commit time; same-second re-login refused", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 60;
    await remember(uid, at, 1);
    const other = at - 10;
    await remember(uid, other, 2);
    const requestId = rid();
    const p = await prepareAll(uid, at, requestId);
    expect(p).toMatchObject({ requestId, state: "issued" });
    expect(typeof p.issuedAt).toBe("number");
    // Resending prepare returns the same record.
    expect(await prepareAll(uid, at, requestId)).toMatchObject({ state: "issued", issuedAt: p.issuedAt });
    await expect(alive(uid, other)).resolves.toBeTruthy();
    const r = await execAll(uid, at, requestId);
    expect(r).toMatchObject({ requestId, state: "done" });
    const a = await authAccount(uid);
    expect(a.sessionsEndedAt.toMillis()).toBe(r.endedAt);
    expect((await device(uid, 1)).endReason).toBe("released_all");
    expect((await device(uid, 2)).endReason).toBe("released_all");
    for (const t of [at, other]) await expectReason(alive(uid, t), "session_released");
    // A login in the commit second (or within the 2 s margin) is refused; 3 s later it is allowed.
    const commitSec = Math.floor(r.endedAt / 1000);
    await expectReason(alive(uid, commitSec), "session_released");
    await expectReason(alive(uid, commitSec + 1), "session_released");
    // auth_time*1000 must be > endedAt + 2000: commitSec + 3 always is.
    await expect(alive(uid, commitSec + 3)).resolves.toBeTruthy();
    expect((await user("dept-a")).sessionsChangedAt).toBeTruthy();
    expect((await db.collection("auditLogs").where("action", "==", "remember_release_all").get()).size).toBe(1);
  });

  it("a resend of a done request returns only the result and does not end a newer session; same session is refused", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 60;
    const requestId = rid();
    await prepareAll(uid, at, requestId);
    const r = await execAll(uid, at, requestId);
    // The same session resending: its session ended (session_released).
    await expectReason(execAll(uid, at, requestId), "session_released");
    // A new login of the same uid (after the boundary) asking again: result only, the boundary does not move.
    const fresh = Math.floor(r.endedAt / 1000) + 5;
    const again = await execAll(uid, fresh, requestId);
    expect(again).toEqual({ requestId, state: "done", endedAt: r.endedAt });
    expect((await authAccount(uid)).sessionsEndedAt.toMillis()).toBe(r.endedAt);
    await expect(alive(uid, fresh)).resolves.toBeTruthy();
  });

  it("request_unknown without a record; request_session_changed after a re-login or re-auth; same-second auth counts as the same session", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 60;
    expect((await errOf(execAll(uid, at, rid()))).reason).toBe("request_unknown");
    const requestId = rid();
    await prepareAll(uid, at, requestId);
    const e = await errOf(execAll(uid, at + 1, requestId));
    expect(e.reason).toBe("request_session_changed");
    expect((await authAccount(uid)).sessionsEndedAt).toBeUndefined();
    // 준비 후 같은 초 인증: a token refresh or a same-second re-login has the same auth_time -> executes.
    await expect(execAll(uid, at, requestId)).resolves.toMatchObject({ state: "done" });
  });

  it("request_expired 10 minutes after the recorded issuedAt (whatever the client sends); nothing ends", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 60;
    const requestId = rid();
    await prepareAll(uid, at, requestId);
    await endRequestRef(uid, requestId).update({ issuedAt: Timestamp.fromMillis(Date.now() - 11 * 60_000) });
    expect((await errOf(execAll(uid, at, requestId))).reason).toBe("request_expired");
    expect((await endRequestRef(uid, requestId).get()).get("state")).toBe("expired");
    expect((await errOf(execAll(uid, at, requestId))).reason).toBe("request_expired");
    expect((await authAccount(uid)).sessionsEndedAt).toBeUndefined();
    await expect(alive(uid, at)).resolves.toBeTruthy();
  });

  it("request_mismatch for a requestId used by another kind/target; Auth refresh tokens are never revoked", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 60;
    const requestId = rid();
    await endRequestRef(uid, requestId).set({
      kind: "admin", state: "issued", issuedAt: Timestamp.now(), byAccountId: "admin-a", byUid: "uid-admin-a", byAuthTime: at,
      targetAccountId: "dept-a", targetUid: uid, reason: "x", endedAt: null,
    });
    expect((await errOf(prepareAll(uid, at, requestId))).reason).toBe("request_mismatch");
    expect((await errOf(execAll(uid, at, requestId))).reason).toBe("request_mismatch");
  });
});

describe("operator path endAllSessionsForUid (scripts/end-remembered-sessions)", () => {
  it("runs the all transaction without a prepare record, is idempotent on requestId, skips inactive logins; not callable", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 60;
    await remember(uid, at, 1);
    const requestId = rid();
    const r = await endAllSessionsForUid(uid, { operator: "ops-test", reason: "feature rollback", requestId });
    expect(r).toMatchObject({ state: "done", already: false, deviceIds: [dev(1)] });
    expect((await authAccount(uid)).sessionsEndedAt.toMillis()).toBe(r.endedAt);
    expect((await device(uid, 1)).endReason).toBe("released_all");
    await expectReason(alive(uid, at), "session_released");
    expect((await endRequestRef(uid, requestId).get()).data()).toMatchObject({ kind: "ops", state: "done", byOperator: "ops-test" });
    const fresh = Math.floor(r.endedAt! / 1000) + 3;
    const again = await endAllSessionsForUid(uid, { operator: "ops-test", reason: "feature rollback", requestId });
    expect(again).toMatchObject({ state: "done", already: true, endedAt: r.endedAt });
    await expect(alive(uid, fresh)).resolves.toBeTruthy();
    // The callable D3 still requires prepare/execute: this record is another kind.
    expect((await errOf(releaseDevicesDef.handler(req({ all: true, requestId }, uid, fresh)))).reason).toBe("request_mismatch");
    await db.doc(`authAccounts/${uid}`).update({ status: "retired" });
    expect(await endAllSessionsForUid(uid, { operator: "ops-test", reason: "x", requestId: rid() })).toMatchObject({ state: "skipped" });
    expect(Object.keys(entry)).not.toContain("endAllSessionsForUid");
  });
});

describe("D6 adminReleaseDevices", () => {
  async function setup() {
    await seedOrg({ code: "10", chairId: "chair-10" }, [{ code: "10.1", leaderId: "dept-a" }]);
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const chair = await seedActiveAccount("chair-10", "chair", "10");
    const chair20 = await seedActiveAccount("chair-20", "chair", "20");
    const admin = await seedActiveAccount("admin-a", "admin", null);
    return { uid, chair, chair20, admin };
  }
  const prep = (by: string, at: number, accountId: string, expectAuthUid: string, requestId: string, reason = "phone lost", totp = false) =>
    adminReleaseDevicesDef.handler(req({ prepare: true, accountId, expectAuthUid, requestId, reason }, by, at, totp));
  const exec = (by: string, at: number, accountId: string, expectAuthUid: string, requestId: string, totp = false) =>
    adminReleaseDevicesDef.handler(req({ accountId, expectAuthUid, requestId }, by, at, totp));

  it("admin: prepare (re-auth + reason) then execute ends every session of the target login; audit", async () => {
    const { uid, admin } = await setup();
    const at = nowSec() - 60;
    await remember(uid, at, 1);
    const by = nowSec() - 10;
    const requestId = rid();
    expect((await errOf(prep(admin, nowSec() - 400, "dept-a", uid, requestId, "phone lost", true))).reason).toBe("reauth_required");
    expect((await errOf(prep(admin, by, "dept-a", uid, requestId, "x", true))).reason).toBe("reason_required");
    const p = await prep(admin, by, "dept-a", uid, requestId, "phone lost", true);
    expect(p).toMatchObject({ requestId, state: "issued" });
    expect((await endRequestRef(uid, requestId).get()).data()).toMatchObject({ kind: "admin", byAccountId: "admin-a", byUid: admin, byAuthTime: by, targetUid: uid, reason: "phone lost" });
    const r = await exec(admin, by, "dept-a", uid, requestId, true);
    expect(r).toMatchObject({ requestId, state: "done" });
    expect((await device(uid, 1)).endReason).toBe("admin_released");
    expect((await authAccount(uid)).sessionsEndedAt.toMillis()).toBe(r.endedAt);
    await expectReason(alive(uid, at), "session_released");
    const audit = (await db.collection("auditLogs").where("action", "==", "remember_admin_release").get()).docs[0].data();
    expect(audit.details).toMatchObject({ endedAuthUid: uid, requestId });
    // The resend after the requester's re-auth expired is the same request: result only.
    await expect(exec(admin, by, "dept-a", uid, requestId, true)).resolves.toEqual(r);
    // Password unchanged: the same login is still linked.
    expect((await user("dept-a")).authUid).toBe(uid);
  });

  it("execution after the requester re-authenticated: request_session_changed (execute only); done result for the same byUid", async () => {
    const { uid, admin } = await setup();
    const by = nowSec() - 30;
    const requestId = rid();
    await prep(admin, by, "dept-a", uid, requestId, "phone lost", true);
    expect((await errOf(exec(admin, by + 5, "dept-a", uid, requestId, true))).reason).toBe("request_session_changed");
    const r = await exec(admin, by, "dept-a", uid, requestId, true);
    // Lookup of the done result from a later session of the same admin login.
    await expect(exec(admin, by + 5, "dept-a", uid, requestId, true)).resolves.toEqual(r);
  });

  it("a resend after the target logged in again does not end the new login", async () => {
    const { uid, admin } = await setup();
    const by = nowSec() - 30;
    const requestId = rid();
    await prep(admin, by, "dept-a", uid, requestId, "phone lost", true);
    const r = await exec(admin, by, "dept-a", uid, requestId, true);
    const relogin = Math.floor(r.endedAt / 1000) + 3;
    await expect(alive(uid, relogin)).resolves.toBeTruthy();
    await exec(admin, by, "dept-a", uid, requestId, true);
    await expect(alive(uid, relogin)).resolves.toBeTruthy();
    expect((await authAccount(uid)).sessionsEndedAt.toMillis()).toBe(r.endedAt);
  });

  it("target_changed when the target's login changed (prepare: no record; execute: nothing ends)", async () => {
    const { uid, admin } = await setup();
    const by = nowSec() - 30;
    expect((await errOf(prep(admin, by, "dept-a", "uid-someone-else", rid(), "phone lost", true))).reason).toBe("target_changed");
    const requestId = rid();
    await prep(admin, by, "dept-a", uid, requestId, "phone lost", true);
    await db.doc("users/dept-a").update({ authUid: "uid-new-holder" });
    expect((await errOf(exec(admin, by, "dept-a", uid, requestId, true))).reason).toBe("target_changed");
    expect((await authAccount(uid)).sessionsEndedAt).toBeUndefined();
    expect((await endRequestRef(uid, requestId).get()).get("state")).toBe("issued");
  });

  it("scope: chair only for its own committee's dept accounts; admin not for itself; requester losing rights changes nothing", async () => {
    const { uid, chair, chair20, admin } = await setup();
    const by = nowSec() - 30;
    expect((await errOf(prep(chair20, by, "dept-a", uid, rid()))).reason).toBe("forbidden");
    expect((await errOf(prep(admin, by, "admin-a", admin, rid(), "phone lost", true))).reason).toBe("self_action");
    const deptReq = await errOf(prep(uid, by, "chair-10", chair, rid()));
    expect(deptReq.reason).toBe("wrong_account_type");
    const requestId = rid();
    await prep(chair, by, "dept-a", uid, requestId);
    // The chair's login is replaced before the execution: refused, nothing ends.
    await db.doc(`authAccounts/${chair}`).update({ status: "retired" });
    expect((await errOf(exec(chair, by, "dept-a", uid, requestId))).reason).toBe("login_not_active");
    expect((await authAccount(uid)).sessionsEndedAt).toBeUndefined();
  });

  it("expectAuthUid comes from the screens' loads: admin account list / detail, the chair's committee departments (in scope only)", async () => {
    const { uid, chair, chair20, admin } = await setup();
    const by = nowSec() - 10;
    // Admin: adminListAccounts / adminGetAccount carry the linked login uid (null when unlinked).
    await seedActiveAccount("dept-b", "dept", "10.2");
    await db.doc("users/dept-b").update({ authUid: null, status: "unregistered" });
    const list = await adminListAccountsDef.handler(req({}, admin, by, true));
    const row = (id: string) => list.accounts.find((a: { accountId: string }) => a.accountId === id) as { authUid: string | null };
    expect(row("dept-a").authUid).toBe(uid);
    expect(row("dept-b").authUid).toBeNull();
    expect((await adminGetAccountDef.handler(req({ accountId: "dept-a" }, admin, by, true))).account.authUid).toBe(uid);
    // Chair: its committee's dept leader carries the uid; another committee's chair cannot load that committee.
    const mine = await getCommitteeDepartmentsDef.handler(req({}, chair, by));
    expect(mine.departments.find((d) => d.code === "10.1")?.leader?.authUid).toBe(uid);
    expect((await errOf(getCommitteeDepartmentsDef.handler(req({ committeeCode: "10" }, chair20, by)))).reason).toBe("not_committee_chair");
    // The chair's button flow: prepare + execute with that uid ends the target's sessions.
    const at = nowSec() - 60;
    await remember(uid, at, 1);
    const requestId = rid();
    await prep(chair, by, "dept-a", mine.departments[0].leader!.authUid!, requestId);
    await expect(exec(chair, by, "dept-a", uid, requestId)).resolves.toMatchObject({ state: "done" });
    expect((await device(uid, 1)).endReason).toBe("admin_released");
  });

  it("a new holder linked to the requester's account cannot fetch or run the old holder's request (request_session_changed)", async () => {
    const { uid, chair } = await setup();
    const by = nowSec() - 30;
    const requestId = rid();
    await prep(chair, by, "dept-a", uid, requestId);
    const newChair = await seedActiveAccount("chair-10", "chair", "10", { uid: "uid-chair-10-new" });
    expect((await errOf(exec(newChair, by, "dept-a", uid, requestId))).reason).toBe("request_session_changed");
    expect((await authAccount(uid)).sessionsEndedAt).toBeUndefined();
  });
});

describe("retirement ends remembered devices (E)", () => {
  it("account reset: active devices -> account_ended, retiredFor, audit; the session is login_not_active", async () => {
    await seedOrg({ code: "10", chairId: "chair-10" }, [{ code: "10.1", leaderId: "dept-a" }]);
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const admin = await seedActiveAccount("admin-a", "admin", null);
    const at = nowSec() - 30;
    await remember(uid, at, 1);
    await remember(uid, at - 1, 2);
    await release(uid, at, [{ deviceId: dev(2) }]);
    await resetAccountsDef.handler(req({ accountIds: ["dept-a"], reason: "holder left", requestId: rid() }, admin, nowSec() - 5, true));
    expect((await device(uid, 1)).endReason).toBe("account_ended");
    expect((await device(uid, 2)).endReason).toBe("released");
    const a = await authAccount(uid);
    expect(a).toMatchObject({ status: "retired", retiredFor: "account_ended" });
    const e = await errOf(alive(uid, at));
    expect(e).toMatchObject({ reason: "login_not_active", retiredFor: "account_ended" });
    expect((await db.collection("auditLogs").where("action", "==", "remember_ended_by_retire").get()).size).toBe(1);
  });

  it("quarantine: devices end as account_ended", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const admin = await seedActiveAccount("admin-a", "admin", null);
    const at = nowSec() - 30;
    await remember(uid, at, 1);
    await adminQuarantineAccountDef.handler(req({ accountId: "dept-a", reason: "suspicious login" }, admin, nowSec() - 5, true));
    expect((await device(uid, 1)).endReason).toBe("account_ended");
    expect((await authAccount(uid)).retiredFor).toBe("account_ended");
  });

  it("deleting a retired login removes its devices and endRequests; an active login is never deleted", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 30;
    await remember(uid, at, 1);
    await releaseDevicesDef.handler(req({ all: true, prepare: true, requestId: rid() }, uid, at));
    expect(await deleteLoginAccountTree(uid)).toBe(false);
    expect(await authAccount(uid)).toBeTruthy();
    await db.doc(`authAccounts/${uid}`).update({ status: "retired" });
    expect(await deleteLoginAccountTree(uid)).toBe(true);
    expect(await authAccount(uid)).toBeUndefined();
    expect((await db.collection(`authAccounts/${uid}/devices`).get()).size).toBe(0);
    expect((await db.collection(`authAccounts/${uid}/endRequests`).get()).size).toBe(0);
  });
});

describe("rate limits (ch.11)", () => {
  it("listRememberedDevices: 30 per account per hour", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 30;
    for (let i = 0; i < 30; i++) await listRememberedDevicesDef.handler(req({}, uid, at));
    expect((await errOf(listRememberedDevicesDef.handler(req({}, uid, at)))).code).toBe("resource-exhausted");
  });
});
