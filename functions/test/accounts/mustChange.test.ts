// Admin-set password gate (design 9.14.2, 9.14.10 A), "처리할 수 있는 사람" (9.14.10 C), default password store
// (9.14.2, 9.14.10 H), redirect end instant (9.14.10 F).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { loginGate, recheckStaffInTx, requireStaff } from "../../src/lib/session";
import { passwordForceChangeOff } from "../../src/lib/env";
import { beforeSignInHandler } from "../../src/accounts/login";
import { isProcessableAccount, isProcessableAccountTx, processableReason, readProcessableTx } from "../../src/accounts/processable";
import {
  defaultPasswordProblem,
  getDefaultPassword,
  isCurrentDefaultPassword,
  isOfflineEmulator,
  readDefaultPasswordVersion,
  setDefaultPassword,
  setDefaultPasswordStore,
  type DefaultPasswordStore,
} from "../../src/lib/defaultPassword";
import { pacificMidnightMs, redirectEndsAtMs } from "../../src/shared/time";
import { fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import { expectReason } from "./util";

const saved = { p: process.env.GCLOUD_PROJECT, f: process.env.PASSWORD_FORCE_CHANGE };
function restoreEnv() {
  process.env.GCLOUD_PROJECT = saved.p;
  if (saved.f === undefined) delete process.env.PASSWORD_FORCE_CHANGE;
  else process.env.PASSWORD_FORCE_CHANGE = saved.f;
}

const days = (n: number) => Timestamp.fromMillis(Date.now() + n * 86400_000);
async function markMustChange(uid: string, until: Timestamp | null = days(7)) {
  await db.doc(`authAccounts/${uid}`).update({ origin: "admin_set", mustChange: true, mustChangeUntil: until });
}

describe("mustChange gate", () => {
  beforeEach(resetEmulators);
  afterEach(restoreEnv);

  it("passwordForceChangeOff needs the exact dev project and PASSWORD_FORCE_CHANGE=off", () => {
    process.env.PASSWORD_FORCE_CHANGE = "off";
    process.env.GCLOUD_PROJECT = "epc-claims-dev";
    expect(passwordForceChangeOff()).toBe(true);
    process.env.GCLOUD_PROJECT = "epc-claims-prod";
    expect(passwordForceChangeOff()).toBe(false);
    process.env.GCLOUD_PROJECT = "epc-claims-dev-2";
    expect(passwordForceChangeOff()).toBe(false);
    process.env.GCLOUD_PROJECT = "epc-claims-dev";
    process.env.PASSWORD_FORCE_CHANGE = "on";
    expect(passwordForceChangeOff()).toBe(false);
  });

  it("loginGate: ok / must_change / expired; dev switch turns both off", () => {
    expect(loginGate(undefined)).toBe("ok");
    expect(loginGate({ mustChange: false })).toBe("ok");
    expect(loginGate({ mustChange: true, mustChangeUntil: days(1) })).toBe("must_change");
    expect(loginGate({ mustChange: true, mustChangeUntil: null })).toBe("must_change");
    expect(loginGate({ mustChange: true, mustChangeUntil: days(-1) })).toBe("expired");
    process.env.PASSWORD_FORCE_CHANGE = "off";
    process.env.GCLOUD_PROJECT = "epc-claims-dev";
    expect(loginGate({ mustChange: true, mustChangeUntil: days(-1) })).toBe("ok");
  });

  it("requireStaff refuses a mustChange login unless allowMustChange; expired refused always", async () => {
    const uid = await seedActiveAccount("dept-m", "dept", "10.1");
    const req = fakeRequest({}, staffToken(uid));
    expect((await requireStaff(req)).mustChange).toBe(false);
    await markMustChange(uid);
    await expectReason(requireStaff(req), "password_change_required");
    const s = await requireStaff(req, { allowMustChange: true });
    expect(s.mustChange).toBe(true);
    // Business commit re-check also refuses.
    await expectReason(db.runTransaction((tx) => recheckStaffInTx(tx, s)), "password_change_required");
    await expect(db.runTransaction((tx) => recheckStaffInTx(tx, s, { allowMustChange: true }))).resolves.toBeTruthy();
    await db.doc(`authAccounts/${uid}`).update({ mustChangeUntil: days(-1) });
    await expectReason(requireStaff(req, { allowMustChange: true }), "password_change_expired");
  });

  it("dev switch: a mustChange login works normally and never expires (listed dev project only)", async () => {
    const uid = await seedActiveAccount("dept-d", "dept", "10.1");
    await markMustChange(uid, days(-1));
    process.env.PASSWORD_FORCE_CHANGE = "off";
    process.env.GCLOUD_PROJECT = "epc-claims-dev";
    const s = await requireStaff(fakeRequest({}, staffToken(uid)));
    expect(s.mustChange).toBe(false);
    process.env.GCLOUD_PROJECT = "epc-claims-prod";
    await expectReason(requireStaff(fakeRequest({}, staffToken(uid))), "password_change_expired");
  });

  it("beforeSignIn blocks an expired admin-set login, allows a pending one", async () => {
    const uid = await seedActiveAccount("dept-s", "dept", "10.1");
    const ev = { data: { uid, email: `${uid}@accounts.invalid`, providerData: [{}] }, additionalUserInfo: { providerId: "password" } } as any;
    await markMustChange(uid);
    await expect(beforeSignInHandler(ev)).resolves.toBeUndefined();
    await db.doc(`authAccounts/${uid}`).update({ mustChangeUntil: days(-1) });
    await expect(beforeSignInHandler(ev)).rejects.toMatchObject({ message: "login_blocked" });
  });
});

describe("processable (9.14.10 C)", () => {
  beforeEach(resetEmulators);
  afterEach(restoreEnv);

  it("pure check covers account, login link, mustChange and expiry", () => {
    const u = { accountId: "a", status: "active" as const, authUid: "u1" };
    const a = { accountId: "a", status: "active" as const };
    expect(processableReason(u, a)).toBeNull();
    expect(processableReason(null, a)).toBe("account_missing");
    expect(processableReason({ ...u, status: "resetting" }, a)).toBe("account_not_active");
    expect(processableReason({ ...u, authUid: null }, a)).toBe("no_login");
    expect(processableReason(u, null)).toBe("login_not_active");
    expect(processableReason(u, { ...a, status: "retired" })).toBe("login_not_active");
    expect(processableReason(u, { ...a, accountId: "b" })).toBe("login_mismatch");
    expect(processableReason(u, { ...a, mustChange: true, mustChangeUntil: days(1) })).toBe("password_change_required");
    expect(processableReason(u, { ...a, mustChange: true, mustChangeUntil: days(-1) })).toBe("password_change_expired");
  });

  it("transaction and plain reads", async () => {
    const uid = await seedActiveAccount("fin-1", "finance", null);
    expect(await isProcessableAccount("fin-1")).toBe(true);
    expect(await db.runTransaction((tx) => isProcessableAccountTx(tx, "fin-1"))).toBe(true);
    await markMustChange(uid);
    const r = await db.runTransaction((tx) => readProcessableTx(tx, "fin-1"));
    expect(r).toMatchObject({ processable: false, reason: "password_change_required" });
    expect(r.user?.accountId).toBe("fin-1");
    expect(await isProcessableAccount("missing")).toBe(false);
  });
});

describe("default password", () => {
  beforeEach(async () => {
    await resetEmulators();
    setDefaultPasswordStore(null);
  });
  afterEach(() => setDefaultPasswordStore(null));

  it("offline: version 1 = epc123 (or env); change pins a new version and disables the old one", async () => {
    expect(isOfflineEmulator()).toBe(true);
    expect(await readDefaultPasswordVersion()).toBe(1);
    const cur = await getDefaultPassword();
    expect(cur.version).toBe(1);
    expect(cur.value).toBe(process.env.ACCOUNT_DEFAULT_PASSWORD || "epc123");
    expect(await isCurrentDefaultPassword(cur.value)).toBe(true);

    const r = await setDefaultPassword("newdefault9", { accountId: "admin", authUid: "uid-admin" });
    expect(r).toEqual({ version: 2, previousVersion: 1, previousDisabled: true });
    const s = (await db.doc("settings/accounts").get()).data()!;
    expect(s.defaultPasswordVersion).toBe(2);
    expect(s.defaultPasswordChangedBy).toEqual({ accountId: "admin", authUid: "uid-admin" });
    expect(JSON.stringify(s)).not.toContain("newdefault9"); // value never in settings
    expect((await getDefaultPassword()).value).toBe("newdefault9");
    await expect(getDefaultPassword(1)).rejects.toThrow(); // old version disabled
    expect(await isCurrentDefaultPassword(cur.value)).toBe(false);
  });

  it("rule: 6+ characters only", () => {
    expect(defaultPasswordProblem("12345")).toBe("password_too_short");
    expect(defaultPasswordProblem("123456")).toBeNull();
    expect(defaultPasswordProblem(" 123456")).toBe("password_whitespace");
  });

  it("an older version never replaces a newer pinned one", async () => {
    const versions = new Map<number, string>([[1, "a"]]);
    const disabled: number[] = [];
    const fake: DefaultPasswordStore = {
      access: async (v) => versions.get(v)!,
      addVersion: async (val) => {
        versions.set(3, val);
        return 3;
      },
      disableVersion: async (v) => void disabled.push(v),
    };
    setDefaultPasswordStore(fake);
    await db.doc("settings/accounts").set({ defaultPasswordVersion: 5 });
    await expect(setDefaultPassword("whatever1", { accountId: "admin", authUid: "u" })).rejects.toThrow("default_password_changed_concurrently");
    expect(await readDefaultPasswordVersion()).toBe(5);
    expect(disabled).toEqual([3]);
  });
});

describe("redirect end instant (9.14.10 F)", () => {
  it("endsOn -> 00:00 PT of the next day, DST-safe", () => {
    expect(new Date(redirectEndsAtMs("2026-12-02")!).toISOString()).toBe("2026-12-03T08:00:00.000Z"); // PST
    expect(new Date(redirectEndsAtMs("2026-07-01")!).toISOString()).toBe("2026-07-02T07:00:00.000Z"); // PDT
    expect(new Date(pacificMidnightMs("2026-03-08")).toISOString()).toBe("2026-03-08T08:00:00.000Z"); // DST start day
    expect(new Date(pacificMidnightMs("2026-11-01")).toISOString()).toBe("2026-11-01T07:00:00.000Z"); // DST end day
    expect(redirectEndsAtMs(null)).toBeNull();
  });
});
