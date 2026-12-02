// 9.11 credential ops: new login per password set, single winner, retired sessions, restart/resume, admin TOTP,
// operator bootstrap / recovery (9.1, 9.12), beforeSignIn.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/mail/contract", () => ({ reexpandNoRecipientEvents: vi.fn(async () => undefined) }));

import { db, Timestamp } from "../../src/lib/firebase";
import { requireStaff, loginEmailFor } from "../../src/lib/session";
import { changePasswordDef, completeCredentialOpDef, completeRegistrationDef, getCredentialOpResultDef, resumeCredentialOpDef } from "../../src/accounts/credentialFns";
import { authOps } from "../../src/accounts/authOps";
import { bootstrapAdmin, recoverAdmin } from "../../src/accounts/operator";
import { beforeSignInHandler } from "../../src/accounts/login";
import { resetEmulators, seedActiveAccount, fakeRequest, staffToken } from "../helpers";
import { authAccount, expectReason, noAuthReq, rid, staffReq, user } from "./util";

const BASE = "https://epc-claims-dev.web.app";
const tokenOf = (link: string) => decodeURIComponent(link.split("#t=")[1]);

describe("credential ops", () => {
  beforeEach(async () => {
    await resetEmulators();
  });
  afterEach(() => vi.restoreAllMocks());

  it("changePassword makes a new login, retires the old one at once, and repeats idempotently", async () => {
    const oldUid = await seedActiveAccount("finance", "finance", null, { createAuthUser: true });
    const requestId = rid();
    const r = await changePasswordDef.handler(staffReq({ requestId, newPassword: "a much better pass" }, oldUid));
    expect(r.stage).toBe("done");
    const u = await user("finance");
    expect(u.authUid).not.toBe(oldUid);
    expect((await authAccount(oldUid)).status).toBe("retired");
    // Old session refused immediately; the new uid works.
    await expectReason(requireStaff(fakeRequest({}, staffToken(oldUid))), "login_not_active");
    await expect(requireStaff(fakeRequest({}, staffToken(u.authUid)))).resolves.toBeTruthy();
    // Result lookup with the op secret only says "done".
    expect(await getCredentialOpResultDef.handler(noAuthReq({ opId: r.opId, opSecret: r.opSecret }))).toEqual({ status: "done", done: true });
    await expectReason(getCredentialOpResultDef.handler(noAuthReq({ opId: r.opId, opSecret: "x".repeat(43) })), "op_not_found");
  });

  it("a password change retried with the same requestId after the switch reports done (old login now retired)", async () => {
    const oldUid = await seedActiveAccount("dept-r", "dept", "10.1");
    const requestId = rid();
    const r = await changePasswordDef.handler(staffReq({ requestId, newPassword: "a much better pass" }, oldUid));
    // Response "lost": the same page presses again with the same requestId and the (now retired) session.
    const again = await changePasswordDef.handler(staffReq({ requestId, newPassword: "a much better pass" }, oldUid));
    expect(again).toMatchObject({ stage: "done", accountId: "dept-r", opId: r.opId, opSecret: r.opSecret });
    expect((await authAccount(oldUid)).status).toBe("retired");
    expect((await db.collection("credentialOps").get()).size).toBe(1);
    // A different requestId from the retired login is still refused.
    await expectReason(changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "a much better pass" }, oldUid)), "login_not_active");
  });

  it("two concurrent password changes: exactly one login ends up linked and active", async () => {
    const uid = await seedActiveAccount("dept-z", "dept", "10.1");
    const results = await Promise.allSettled([
      changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "first new phrase" }, uid)),
      changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "second new phrase" }, uid)),
    ]);
    expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    const u = await user("dept-z");
    const active = await db.collection("authAccounts").where("accountId", "==", "dept-z").where("status", "==", "active").get();
    expect(active.docs.map((d) => d.id)).toEqual([u.authUid]);
    const winners = (await db.collection("credentialOps").get()).docs.flatMap((d) => d.get("attempts").filter((a: any) => a.status === "winner"));
    expect(winners.map((w: any) => w.uid)).toContain(u.authUid);
  });

  it("requires a recent re-auth and the still-linked login", async () => {
    const uid = await seedActiveAccount("chair-x", "chair", "10");
    const old = Math.floor(Date.now() / 1000) - 3600;
    await expectReason(changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "a much better pass" }, uid, { authTimeSec: old })), "reauth_required");
  });

  it("an attempt whose Auth create failed is abandoned; resume uses a NEW uid and wins", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const requestId = rid();
    const spy = vi.spyOn(authOps, "createLoginUser").mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "auth/internal-error" }));
    await expectReason(changePasswordDef.handler(staffReq({ requestId, newPassword: "a much better pass" }, uid)), "auth_create_failed");
    spy.mockRestore();
    const r = await resumeCredentialOpDef.handler(staffReq({ requestId, evidence: { kind: "change" }, newPassword: "a much better pass" }, uid));
    expect(r.stage).toBe("done");
    const op = (await db.doc(`credentialOps/${r.opId}`).get()).data()!;
    expect(op.attempts.map((a: any) => a.status)).toEqual(["abandoned", "winner"]);
    expect(op.attempts[0].uid).not.toBe(op.attempts[1].uid);
    expect((await user("dept-a")).authUid).toBe(op.attempts[1].uid);
    // abandoned uid has no position access even if it exists.
    await expectReason(requireStaff(fakeRequest({}, staffToken(op.attempts[0].uid))), "login_not_active");
  });

  it("a revoke (epoch bump) during the op makes the switch fail", async () => {
    const uid = await seedActiveAccount("dept-b", "dept", "10.1");
    const spy = vi.spyOn(authOps, "createLoginUser").mockImplementation(async (newUid, pw, v) => {
      // Someone quarantines the account while Auth is creating the user.
      const u = await user("dept-b");
      await db.doc("users/dept-b").update({ credentialControl: { epoch: (u.credentialControl?.epoch ?? 0) + 1, opId: null }, authUid: null, status: "resetting" });
      spy.mockRestore();
      await authOps.createLoginUser(newUid, pw, v);
    });
    await expectReason(changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "a much better pass" }, uid)), "login_changed");
    expect((await user("dept-b")).authUid).toBeNull();
  });

  it("expired op cannot be switched", async () => {
    const uid = await seedActiveAccount("dept-c", "dept", "10.1");
    const requestId = rid();
    const spy = vi.spyOn(authOps, "createLoginUser").mockRejectedValueOnce(new Error("boom"));
    await expect(changePasswordDef.handler(staffReq({ requestId, newPassword: "a much better pass" }, uid))).rejects.toThrow();
    spy.mockRestore();
    const ops = await db.collection("credentialOps").get();
    await ops.docs[0].ref.update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await expectReason(resumeCredentialOpDef.handler(staffReq({ requestId, evidence: { kind: "change" }, newPassword: "a much better pass" }, uid)), "op_expired");
  });

  it("first admin: bootstrap link -> enrolling login -> TOTP token switch; password-only token refused", async () => {
    const b = await bootstrapAdmin({ operator: "op@kepc.org", baseUrl: BASE, holderName: "관리자 김" });
    expect(b.link.startsWith(`${BASE}/register/complete#t=op.`)).toBe(true);
    const rec = (await db.doc(`operatorRecoveries/${b.recordId}`).get()).data()!;
    expect(JSON.stringify(rec)).not.toContain(b.token.split(".")[2]); // only the hash is stored
    await expect(bootstrapAdmin({ operator: "op@kepc.org", baseUrl: BASE })).resolves.toBeTruthy(); // rerun replaces the link
    await expectReason(completeRegistrationDef.handler(noAuthReq({ requestId: rid(), token: b.token, newPassword: "keeper safe phrase" })), "link_invalid");

    const again = await bootstrapAdmin({ operator: "op@kepc.org", baseUrl: BASE });
    const requestId = rid();
    const start = await completeRegistrationDef.handler(noAuthReq({ requestId, token: tokenOf(again.link), newPassword: "a keeper safe phrase" }));
    expect(start.stage).toBe("enroll_totp");
    if (start.stage !== "enroll_totp") return;
    const enrolling = await authAccount(start.uid);
    expect(enrolling.status).toBe("enrolling");
    // enrolling passes beforeSignIn but has no position rights.
    await expect(beforeSignInHandler({ data: { uid: start.uid, email: loginEmailFor(start.uid), providerData: [{}] } as any })).resolves.toBeUndefined();
    await expectReason(requireStaff(fakeRequest({}, staffToken(start.uid, { totp: true }))), "login_not_active");

    // Password-only token cannot complete; TOTP-enrolled + TOTP token can.
    await expectReason(completeCredentialOpDef.handler(staffReq({ opId: start.opId, attemptNo: start.attemptNo }, start.uid)), "totp_required");
    vi.spyOn(authOps, "hasTotp").mockResolvedValue(false);
    await expectReason(completeCredentialOpDef.handler(staffReq({ opId: start.opId, attemptNo: start.attemptNo }, start.uid, { totp: true })), "totp_not_enrolled");
    vi.spyOn(authOps, "hasTotp").mockResolvedValue(true);
    const done = await completeCredentialOpDef.handler(staffReq({ opId: start.opId, attemptNo: start.attemptNo }, start.uid, { totp: true }));
    expect(done.stage).toBe("done");
    const u = await user("admin");
    expect(u.status).toBe("active");
    expect(u.authUid).toBe(start.uid);
    expect((await db.doc("settings/admins").get()).get("active")).toEqual(["admin"]);
    await expect(requireStaff(fakeRequest({}, staffToken(start.uid, { totp: true })))).resolves.toMatchObject({ accountId: "admin" });
    // Bootstrap refused once an admin is active.
    await expect(bootstrapAdmin({ operator: "op@kepc.org", baseUrl: BASE })).rejects.toThrow(/already exists/);
  });

  it("dev ADMIN_TOTP=off (listed project only): admin link finishes without TOTP, login marked mfa:'off' (9.10.1 B)", async () => {
    const saved = { p: process.env.GCLOUD_PROJECT, t: process.env.ADMIN_TOTP };
    try {
      // An unlisted project ignores the switch: still the TOTP path.
      process.env.ADMIN_TOTP = "off";
      const b0 = await bootstrapAdmin({ operator: "op@kepc.org", baseUrl: BASE });
      const s0 = await completeRegistrationDef.handler(noAuthReq({ requestId: rid(), token: tokenOf(b0.link), newPassword: "a keeper safe phrase" }));
      expect(s0.stage).toBe("enroll_totp");

      process.env.GCLOUD_PROJECT = "epc-claims-dev";
      const b = await bootstrapAdmin({ operator: "op@kepc.org", baseUrl: BASE });
      const done = await completeRegistrationDef.handler(noAuthReq({ requestId: rid(), token: tokenOf(b.link), newPassword: "a keeper safe phrase" }));
      expect(done.stage).toBe("done");
      const u = await user("admin");
      expect(u.status).toBe("active");
      const login = await authAccount(u.authUid!);
      expect(login.status).toBe("active");
      expect(login.mfa).toBe("off");
      // Password-only admin token works in dev.
      await expect(requireStaff(fakeRequest({}, staffToken(u.authUid!)))).resolves.toMatchObject({ accountId: "admin" });
      // Back in production the same token is refused.
      process.env.GCLOUD_PROJECT = saved.p;
      await expectReason(requireStaff(fakeRequest({}, staffToken(u.authUid!))), "totp_required");
    } finally {
      process.env.GCLOUD_PROJECT = saved.p;
      if (saved.t === undefined) delete process.env.ADMIN_TOTP;
      else process.env.ADMIN_TOTP = saved.t;
    }
  });

  it("operator recovery: refused if another admin is active; otherwise revokes and relinks via TOTP", async () => {
    const a1 = await seedActiveAccount("admin", "admin", null);
    await seedActiveAccount("admin-2", "admin", null);
    await db.doc("settings/admins").set({ active: ["admin", "admin-2"] });
    await expect(recoverAdmin({ operator: "op@kepc.org", baseUrl: BASE, accountId: "admin", reason: "TOTP 기기 분실" })).rejects.toThrow(/Another admin/);

    await db.doc("users/admin-2").update({ status: "disabled", authUid: null });
    await db.doc("settings/admins").set({ active: ["admin"] });
    const rec = await recoverAdmin({ operator: "op@kepc.org", baseUrl: BASE, accountId: "admin", reason: "TOTP 기기 분실" });
    expect((await user("admin")).status).toBe("pending_approval");
    expect((await authAccount(a1)).status).toBe("retired");
    await expectReason(requireStaff(fakeRequest({}, staffToken(a1, { totp: true }))), "login_not_active");
    const start = await completeRegistrationDef.handler(noAuthReq({ requestId: rid(), token: rec.token, newPassword: "recovered keeper phrase" }));
    if (start.stage !== "enroll_totp") throw new Error("expected enroll_totp");
    vi.spyOn(authOps, "hasTotp").mockResolvedValue(true);
    await completeCredentialOpDef.handler(staffReq({ opId: start.opId, attemptNo: start.attemptNo }, start.uid, { totp: true }));
    expect((await user("admin")).status).toBe("active");
    expect((await db.doc("settings/admins").get()).get("active")).toEqual(["admin"]);
    expect((await db.doc(`operatorRecoveries/${rec.recordId}`).get()).get("used")).toBe(true);
  });

  it("beforeSignIn: blocks changed emails, retired and expired-enrolling logins; anonymous passes", async () => {
    const uid = await seedActiveAccount("dept-d", "dept", "10.1");
    await expect(beforeSignInHandler({ data: { uid, email: loginEmailFor(uid), providerData: [{}] } as any })).resolves.toBeUndefined();
    await expect(beforeSignInHandler({ data: { uid, email: "me@gmail.com", providerData: [{}] } as any })).rejects.toThrow(/login_blocked/);
    await db.doc(`authAccounts/${uid}`).update({ status: "retired" });
    await expect(beforeSignInHandler({ data: { uid, email: loginEmailFor(uid), providerData: [{}] } as any })).rejects.toThrow(/login_blocked/);
    await db.doc("authAccounts/enr").set({ accountId: "admin", accountType: "admin", status: "enrolling", enrollingUntil: Timestamp.fromMillis(Date.now() - 1) });
    await expect(beforeSignInHandler({ data: { uid: "enr", email: loginEmailFor("enr"), providerData: [{}] } as any })).rejects.toThrow(/login_blocked/);
    await expect(beforeSignInHandler({ data: { uid: "anon", providerData: [] } as any })).resolves.toBeUndefined();
  });
});
