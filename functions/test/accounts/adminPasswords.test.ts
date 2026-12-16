// Default password and admin-set passwords (design 9.14.2), the holder proof for finishing a mustChange login
// (9.14.10 A), the bulk retry contract (9.14.10 H) and the 7-day expiry job.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/mail/contract", () => ({ reexpandNoRecipientEvents: vi.fn(async () => undefined) }));

import { db, Timestamp } from "../../src/lib/firebase";
import { requireStaff } from "../../src/lib/session";
import {
  adminGetDefaultPasswordDef,
  adminSetDefaultPasswordDef,
  adminSetPasswordsDef,
  runExpireAdminSetPasswords,
} from "../../src/accounts/adminPasswords";
import { getMustChangeInfoDef, sendMustChangeCodeDef } from "../../src/accounts/mustChangeFlow";
import { changePasswordDef } from "../../src/accounts/credentialFns";
import { prepareSetActiveAliasTx } from "../../src/accounts/addressReservations";
import { getDefaultPassword } from "../../src/lib/defaultPassword";
import { authOps } from "../../src/accounts/authOps";
import { fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import { authAccount, expectReason, mailsOfType, rid, staffReq, user } from "./util";

const adminReq = <T>(data: T, uid = "uid-admin") => staffReq(data, uid, { totp: true });
const CUSTOM = "river stone 42";

const saved = { p: process.env.GCLOUD_PROJECT, f: process.env.PASSWORD_FORCE_CHANGE };
function restoreEnv() {
  process.env.GCLOUD_PROJECT = saved.p;
  if (saved.f === undefined) delete process.env.PASSWORD_FORCE_CHANGE;
  else process.env.PASSWORD_FORCE_CHANGE = saved.f;
}

async function seedAll() {
  await seedActiveAccount("admin", "admin", null, { uid: "uid-admin" });
  await seedActiveAccount("finance", "finance", null);
  await seedActiveAccount("chair-1", "chair", "10");
  await seedActiveAccount("dept-a", "dept", "10.1");
  await seedActiveAccount("dept-b", "dept", "10.2");
  await db.doc("users/dept-b").update({ status: "unregistered", authUid: null });
}

async function setAlias(accountId: string, address: string) {
  await db.runTransaction(async (tx) => {
    const r = await prepareSetActiveAliasTx(tx, { accountId, address });
    if (!r.ok) throw new Error(r.reason);
    r.apply();
  });
}

/** Run an admin set for one account; returns the new login uid and transfer code. */
async function adminSet(accountId: string, mode: "custom" | "default" = "custom") {
  const r = await adminSetPasswordsDef.handler(adminReq({ accountIds: [accountId], mode, ...(mode === "custom" ? { password: CUSTOM } : {}), requestId: rid() }));
  const row = r.results[0];
  expect(row.outcome).toBe("success");
  const u = await user(accountId);
  return { uid: u.authUid as string, code: row.transferCode as string | undefined, r };
}

describe("default password", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedAll();
  });

  it("admin views (version, no value in audit) and changes it; 6+ chars only; non-admin refused", async () => {
    const v = await adminGetDefaultPasswordDef.handler(adminReq({}));
    expect(v).toEqual({ value: "epc123", version: 1 });
    await expectReason(adminSetDefaultPasswordDef.handler(adminReq({ value: "12345" })), "password_too_short");
    const c = await adminSetDefaultPasswordDef.handler(adminReq({ value: "123456" })); // blocklist not applied
    expect(c.version).toBe(2);
    expect((await adminGetDefaultPasswordDef.handler(adminReq({}))).value).toBe("123456");
    const audits = (await db.collection("auditLogs").get()).docs.map((d) => d.data());
    expect(audits.map((a) => a.action).sort()).toEqual(["default_password.change", "default_password.view", "default_password.view"]);
    expect(JSON.stringify(audits)).not.toContain("epc123");
    expect(JSON.stringify(audits)).not.toContain("123456");
    await expectReason(adminGetDefaultPasswordDef.handler(staffReq({}, "uid-finance")), "wrong_account_type");
    const old = Math.floor(Date.now() / 1000) - 600;
    await expectReason(adminGetDefaultPasswordDef.handler(staffReq({}, "uid-admin", { totp: true, authTimeSec: old })), "reauth_required");
  });
});

describe("adminSetPasswords", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedAll();
  });
  afterEach(() => {
    restoreEnv();
    vi.restoreAllMocks();
  });

  it("bulk custom: targets only active chair/dept/finance; new logins mustChange + 7 days + transfer code; old sessions end", async () => {
    const before = { fin: (await user("finance")).authUid, "chair-1": (await user("chair-1")).authUid };
    const r = await adminSetPasswordsDef.handler(adminReq({ accountIds: ["finance", "chair-1", "admin", "dept-b", "nope"], mode: "custom", password: CUSTOM, requestId: rid() }));
    const by = Object.fromEntries(r.results.map((x) => [x.accountId, x]));
    expect(by.finance.outcome).toBe("success");
    expect(by["chair-1"].outcome).toBe("success");
    expect(by.admin).toMatchObject({ outcome: "skipped", reason: "admin_account" });
    expect(by["dept-b"]).toMatchObject({ outcome: "skipped", reason: "status_unregistered" });
    expect(by.nope).toMatchObject({ outcome: "skipped", reason: "account_not_found" });
    expect(by.finance.transferCode).toMatch(/^\d{8}$/);
    expect(r.mustChange).toBe(true);

    const fin = await user("finance");
    expect(fin.authUid).not.toBe(before.fin);
    expect((await authAccount(before.fin)).status).toBe("retired");
    const login = await authAccount(fin.authUid);
    expect(login).toMatchObject({ origin: "admin_set", mustChange: true, status: "active" });
    const until = login.mustChangeUntil.toMillis() - Date.now();
    expect(until).toBeGreaterThan(6.9 * 86400_000);
    expect(until).toBeLessThanOrEqual(7 * 86400_000);
    expect(login.transferCodeHash).toMatch(/^[0-9a-f]{64}$/);
    // Old session refused; the new one only for the change.
    await expectReason(requireStaff(fakeRequest({}, staffToken(before.fin))), "login_not_active");
    await expectReason(requireStaff(fakeRequest({}, staffToken(fin.authUid))), "password_change_required");

    // Notice mail to the account, no password; nothing stores the password or the code.
    const notices = await mailsOfType("admin_password_set");
    expect(notices.map((m) => m.to[0].accountId).sort()).toEqual(["chair-1", "finance"]);
    const everything = JSON.stringify([
      (await db.collection("adminPasswordBatches").get()).docs.map((d) => d.data()),
      (await db.collection("credentialOps").get()).docs.map((d) => d.data()),
      (await db.collection("auditLogs").get()).docs.map((d) => d.data()),
      (await db.collection("mailEvents").get()).docs.map((d) => d.data()),
    ]);
    expect(everything).not.toContain(CUSTOM);
    expect(everything).not.toContain(by.finance.transferCode);
  });

  it("same requestId: no second set, no codes again; different input rejected; > 50 refused", async () => {
    const requestId = rid();
    const input = { accountIds: ["finance", "chair-1"], mode: "custom" as const, password: CUSTOM, requestId };
    await adminSetPasswordsDef.handler(adminReq(input));
    const uid1 = (await user("finance")).authUid;
    const again = await adminSetPasswordsDef.handler(adminReq(input));
    expect(again.repeated).toBe(true);
    expect(again.results.every((x) => x.outcome === "success" && !("transferCode" in x))).toBe(true);
    expect((await user("finance")).authUid).toBe(uid1);
    await expectReason(adminSetPasswordsDef.handler(adminReq({ ...input, accountIds: ["finance"] })), "request_conflict");
    await expectReason(adminSetPasswordsDef.handler(adminReq({ ...input, mode: "default", password: undefined })), "request_conflict");
    const many = Array.from({ length: 51 }, (_, i) => `dept-${i}`);
    await expectReason(adminSetPasswordsDef.handler(adminReq({ accountIds: many, mode: "default", requestId: rid() })), "invalid_input");
  });

  it("custom password rules: blocklist refuses the request; containing an account id fails only that account", async () => {
    await expectReason(adminSetPasswordsDef.handler(adminReq({ accountIds: ["finance"], mode: "custom", password: "123456", requestId: rid() })), "password_too_common");
    const r = await adminSetPasswordsDef.handler(adminReq({ accountIds: ["finance", "chair-1"], mode: "custom", password: "xx-dept-a-yy", requestId: rid() }));
    expect(r.results.map((x) => x.outcome)).toEqual(["success", "success"]);
    const r2 = await adminSetPasswordsDef.handler(adminReq({ accountIds: ["dept-a", "chair-1"], mode: "custom", password: "xx-dept-a-yy", requestId: rid() }));
    expect(r2.results[0]).toMatchObject({ accountId: "dept-a", outcome: "failed", reason: "password_contains_id" });
    expect(r2.results[1].outcome).toBe("success");
  });

  it("partial failure: other accounts go on; failed ones are redone with a new request", async () => {
    const orig = authOps.createLoginUser;
    let n = 0;
    vi.spyOn(authOps, "createLoginUser").mockImplementation(async (...a) => {
      if (n++ === 0) throw Object.assign(new Error("x"), { code: "auth/internal-error" });
      return orig(...a);
    });
    const r = await adminSetPasswordsDef.handler(adminReq({ accountIds: ["finance"], mode: "default", requestId: rid() }));
    expect(r.results[0]).toMatchObject({ outcome: "failed", reason: "auth_create_failed" });
    const r2 = await adminSetPasswordsDef.handler(adminReq({ accountIds: ["finance", "chair-1"], mode: "default", requestId: rid() }));
    expect(r2.results).toMatchObject([{ outcome: "success" }, { outcome: "success" }]);
  });

  it("default mode pins the secret version at the start (audit has version, no value)", async () => {
    await adminSetDefaultPasswordDef.handler(adminReq({ value: "temp-pass-9" }));
    const r = await adminSetPasswordsDef.handler(adminReq({ accountIds: ["finance"], mode: "default", requestId: rid() }));
    expect(r.results[0].outcome).toBe("success");
    const audit = (await db.collection("auditLogs").where("action", "==", "credential.admin_set").get()).docs[0].data();
    expect(audit.details).toMatchObject({ mode: "default", defaultVersion: 2, mustChange: true });
    expect(audit.actor).toMatchObject({ accountId: "admin" });
    expect((await getDefaultPassword()).version).toBe(2);
  });

  it("dev switch (PASSWORD_FORCE_CHANGE=off, listed dev project): mustChange false, no deadline, no transfer code", async () => {
    process.env.PASSWORD_FORCE_CHANGE = "off";
    process.env.GCLOUD_PROJECT = "epc-claims-dev";
    const r = await adminSetPasswordsDef.handler(adminReq({ accountIds: ["finance"], mode: "custom", password: CUSTOM, requestId: rid() }));
    restoreEnv();
    expect(r.mustChange).toBe(false);
    expect(r.results[0].transferCode).toBeUndefined();
    const login = await authAccount((await user("finance")).authUid);
    expect(login).toMatchObject({ origin: "admin_set", mustChange: false, mustChangeUntil: null, transferCodeHash: null });
  });
});

describe("finishing an admin-set password (9.14.10 A)", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedAll();
  });
  afterEach(() => vi.restoreAllMocks());

  it("transfer code: wrong code counts, then the right one changes the password; mustChange login retired", async () => {
    const { uid, code } = await adminSet("dept-a");
    const info = await getMustChangeInfoDef.handler(staffReq({}, uid));
    expect(info).toMatchObject({ mustChange: true, adminSet: true, aliasMasked: null, transferCodeUsable: true });
    await expectReason(changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "my own phrase" }, uid)), "proof_required");
    await expectReason(changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "my own phrase", proof: { kind: "transfer_code", code: "00000000" } }, uid)), "code_invalid");
    expect((await authAccount(uid)).transferCodeAttempts).toBe(1);
    // Not the admin-set value.
    await expectReason(changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: CUSTOM, proof: { kind: "transfer_code", code: code! } }, uid)), "password_same_as_admin_set");
    const r = await changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "my own phrase", proof: { kind: "transfer_code", code: code! } }, uid));
    expect(r.stage).toBe("done");
    const u = await user("dept-a");
    expect(u.authUid).not.toBe(uid);
    expect(await authAccount(uid)).toMatchObject({ status: "retired", transferCodeHash: null });
    expect(await authAccount(u.authUid)).toMatchObject({ origin: "self_change", mustChange: false, mustChangeUntil: null });
    await expect(requireStaff(fakeRequest({}, staffToken(u.authUid)))).resolves.toBeTruthy();
  });

  it("default password as the new one is refused (when 6+ chars)", async () => {
    await adminSetDefaultPasswordDef.handler(adminReq({ value: "church-default-1" }));
    const { uid, code } = await adminSet("dept-a", "default");
    await expectReason(
      changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "church-default-1", proof: { kind: "transfer_code", code: code! } }, uid)),
      "password_is_default",
    );
  });

  it("transfer code locks after 5 wrong tries", async () => {
    const { uid, code } = await adminSet("dept-a");
    for (let i = 0; i < 5; i++) {
      await expectReason(changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "my own phrase", proof: { kind: "transfer_code", code: "11111111" } }, uid)), "code_invalid");
    }
    await expectReason(changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "my own phrase", proof: { kind: "transfer_code", code: code! } }, uid)), "code_locked");
  });

  it("email code to the registered login personal email; resend voids the old code; alias change voids it", async () => {
    await setAlias("dept-a", "holder.a@example.com");
    const { uid } = await adminSet("dept-a");
    expect((await getMustChangeInfoDef.handler(staffReq({}, uid))).aliasMasked).toBe("ho***@example.com");
    await sendMustChangeCodeDef.handler(staffReq({}, uid));
    const first = (await mailsOfType("must_change_code"))[0];
    expect(first.to).toEqual([{ kind: "address", email: "holder.a@example.com" }]);
    await sendMustChangeCodeDef.handler(staffReq({}, uid));
    const all = await mailsOfType("must_change_code");
    const second = all.find((m) => m.id !== first.id)!;
    if (first.data.code !== second.data.code) {
      await expectReason(changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "my own phrase", proof: { kind: "email_code", code: first.data.code } }, uid)), "code_invalid");
    }
    const r = await changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "my own phrase", proof: { kind: "email_code", code: second.data.code } }, uid));
    expect(r.stage).toBe("done");
  });

  it("email code is dead once the alias changed; account without alias cannot request one", async () => {
    const { uid } = await adminSet("dept-a");
    await expectReason(sendMustChangeCodeDef.handler(staffReq({}, uid)), "no_login_alias");
    // Alias added later -> code sent; then the alias is replaced -> the code no longer works.
    await setAlias("dept-a", "first@example.com");
    await sendMustChangeCodeDef.handler(staffReq({}, uid));
    const m = (await mailsOfType("must_change_code"))[0];
    await setAlias("dept-a", "second@example.com");
    await expectReason(changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "my own phrase", proof: { kind: "email_code", code: m.data.code } }, uid)), "code_expired");
  });

  it("past the 7-day deadline: change refused, the daily job retires the login, the account stays active", async () => {
    const { uid, code } = await adminSet("dept-a");
    await db.doc(`authAccounts/${uid}`).update({ mustChangeUntil: Timestamp.fromMillis(Date.now() - 1000) });
    await expectReason(
      changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "my own phrase", proof: { kind: "transfer_code", code: code! } }, uid)),
      "password_change_expired",
    );
    // 9.10.2 E: an active device doc of the login (seeded directly) ends with the retirement.
    const devRef = db.doc(`authAccounts/${uid}/devices/${"device-1".padEnd(22, "x")}`);
    await devRef.set({ deviceId: devRef.id, endedAt: null, endReason: null, expiresAt: Timestamp.fromMillis(Date.now() + 86_400_000) });
    vi.spyOn(authOps, "disableLoginUser").mockResolvedValue("disabled");
    const out = await runExpireAdminSetPasswords();
    expect(out.retired).toEqual([uid]);
    expect(await authAccount(uid)).toMatchObject({ status: "retired", retiredFor: "admin_set_expired" });
    expect((await devRef.get()).get("endReason")).toBe("password_changed");
    const u = await user("dept-a");
    expect(u.status).toBe("active");
    expect(u.authUid).toBeNull();
    // Admin can set it again (no current login).
    const again = await adminSetPasswordsDef.handler(adminReq({ accountIds: ["dept-a"], mode: "default", requestId: rid() }));
    expect(again.results[0].outcome).toBe("success");
    // A fresh (unexpired) admin-set login is left alone.
    expect((await runExpireAdminSetPasswords()).retired).toEqual([]);
  });
});
