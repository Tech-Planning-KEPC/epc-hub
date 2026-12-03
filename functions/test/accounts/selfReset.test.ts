// 9.14.8 self password reset by personal email (9.14.10 G) and 9.14.7 login alias change/remove (9.14.9 conflicts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/mail/contract", () => ({ reexpandNoRecipientEvents: vi.fn(async () => undefined) }));
vi.mock("../../src/lib/env", async (orig) => {
  const m = await orig<typeof import("../../src/lib/env")>();
  return { ...m, adminTotpOff: vi.fn(() => false) };
});

import { db, Timestamp } from "../../src/lib/firebase";
import { adminTotpOff } from "../../src/lib/env";
import { requireStaff } from "../../src/lib/session";
import { prepareSetActiveAliasTx, prepareReleaseAllAliasesTx } from "../../src/accounts/addressReservations";
import { completeSelfPasswordResetDef, requestSelfPasswordResetDef, verifySelfPasswordResetDef } from "../../src/accounts/selfReset";
import {
  adminRemoveLoginAliasDef,
  getMyLoginAliasDef,
  removeLoginAliasDef,
  startLoginAliasChangeDef,
  verifyLoginAliasChangeDef,
} from "../../src/accounts/aliasChange";
import { decidePasswordResetDef, requestPasswordResetDef } from "../../src/accounts/passwordReset";
import { addVerifiedNotifyEmail, fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import { anonReq, authAccount, expectReason, L, lastMail, mailsOfType, reserveLoginId, seedOrg, staffReq, user } from "./util";

const ALIAS = "holder.one@example.com";

/** Give an active account an active login alias; changedAt `hoursAgo` (null = set at registration). */
async function seedAlias(accountId: string, email = ALIAS, hoursAgo: number | null = null) {
  await db.runTransaction(async (tx) => {
    const r = await prepareSetActiveAliasTx(tx, { accountId, address: email });
    if (!r.ok) throw new Error(`alias not set: ${r.reason}`);
    r.apply();
  });
  await db.doc(`users/${accountId}`).update({ "loginAlias.changedAt": hoursAgo === null ? null : Timestamp.fromMillis(Date.now() - hoursAgo * 3600_000) });
}

async function seedHolder(accountId = "dept-a", type: "dept" | "admin" | "chair" = "dept", scope: string | null = "10.1") {
  const uid = await seedActiveAccount(accountId, type, scope);
  await reserveLoginId(accountId);
  await seedAlias(accountId);
  return uid;
}

const codeMails = async () => mailsOfType("self_reset_code");

async function requestAndProof(address: string, anon = "anon-1") {
  const r = await requestSelfPasswordResetDef.handler(anonReq({ address }, anon));
  const mail = (await codeMails()).find((m) => m.data.requestId === r.requestId);
  if (!mail) throw new Error("no code mail");
  const v = await verifySelfPasswordResetDef.handler(anonReq({ requestId: r.requestId, code: mail.data.code }, anon));
  return { requestId: r.requestId, proof: v.proof, mail };
}

describe("self password reset (9.14.8)", () => {
  beforeEach(async () => {
    await resetEmulators();
    vi.mocked(adminTotpOff).mockReturnValue(false);
  });
  afterEach(() => vi.restoreAllMocks());

  it("code goes only to the alias (asked by login id or alias); reset makes a new login, ends the old one, mails both", async () => {
    const oldUid = await seedHolder();
    // via login id
    const a = await requestSelfPasswordResetDef.handler(anonReq({ address: L("dept-a").toUpperCase() }));
    expect(Object.keys(a).sort()).toEqual(["minutes", "requestId"]);
    let mails = await codeMails();
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toEqual([{ kind: "address", email: ALIAS }]);
    // via alias (resend voids the first code)
    const { proof } = await requestAndProof("Holder.One@Example.com");
    mails = await codeMails();
    expect(mails).toHaveLength(2);
    expect(mails.every((m) => m.to.length === 1 && m.to[0].email === ALIAS)).toBe(true);
    await expectReason(verifySelfPasswordResetDef.handler(anonReq({ requestId: a.requestId, code: mails.find((m) => m.data.requestId === a.requestId)!.data.code })), "code_expired");

    const done = await completeSelfPasswordResetDef.handler(anonReq({ proof, newPassword: "a fresh pass phrase" }));
    expect(done).toEqual({ stage: "done" });
    const u = await user("dept-a");
    expect(u.authUid).not.toBe(oldUid);
    const nl = await authAccount(u.authUid);
    expect(nl).toMatchObject({ status: "active", origin: "reset_link", mustChange: false });
    expect((await authAccount(oldUid)).status).toBe("retired");
    await expectReason(requireStaff(fakeRequest({}, staffToken(oldUid))), "login_not_active");
    const notice = await lastMail("self_reset_done");
    expect(notice.to.map((t: any) => t.email).sort()).toEqual([ALIAS, L("dept-a")].sort());
    const audit = await db.collection("auditLogs").where("action", "==", "credential.self_reset").get();
    expect(audit.docs[0].get("details")).toMatchObject({ method: "self_email", ipBand: "203.0.113.0/24" });
    // Same proof again: reports done, changes nothing.
    expect(await completeSelfPasswordResetDef.handler(anonReq({ proof, newPassword: "a fresh pass phrase" }))).toEqual({ stage: "done" });
    expect((await user("dept-a")).authUid).toBe(u.authUid);
  });

  it("same answer and no mail for unknown / no alias / not active / recent alias / production admin; >= 300 ms", async () => {
    await seedActiveAccount("dept-n", "dept", "10.2");
    await reserveLoginId("dept-n");
    await seedActiveAccount("dept-r", "dept", "10.3");
    await reserveLoginId("dept-r");
    await seedAlias("dept-r", "recent@example.com", 10);
    await seedActiveAccount("dept-s", "dept", "10.4");
    await reserveLoginId("dept-s");
    await seedAlias("dept-s", "stopped@example.com");
    await db.doc("users/dept-s").update({ status: "suspended" });
    await seedActiveAccount("admin-1", "admin", null);
    await reserveLoginId("admin-1");
    await seedAlias("admin-1", "admin.person@example.com");
    for (const address of ["nobody@example.com", L("dept-n"), "recent@example.com", L("dept-s"), "admin.person@example.com", "not-an-address"]) {
      const t = Date.now();
      const r = await requestSelfPasswordResetDef.handler(anonReq({ address }));
      expect(Date.now() - t).toBeGreaterThanOrEqual(295);
      expect(Object.keys(r).sort()).toEqual(["minutes", "requestId"]);
      expect(r.requestId).toMatch(/^[A-Za-z0-9_-]{24}$/);
    }
    expect(await codeMails()).toHaveLength(0);
    // A fake request id behaves like a wrong code.
    await expectReason(verifySelfPasswordResetDef.handler(anonReq({ requestId: "A".repeat(24), code: "123456" })), "code_invalid");
    // Dev with ADMIN_TOTP=off: admins may use it.
    vi.mocked(adminTotpOff).mockReturnValue(true);
    await requestSelfPasswordResetDef.handler(anonReq({ address: "admin.person@example.com" }));
    expect(await codeMails()).toHaveLength(1);
  });

  it("72 hours after the alias change it works again", async () => {
    await seedActiveAccount("dept-r", "dept", "10.3");
    await reserveLoginId("dept-r");
    await seedAlias("dept-r", "recent@example.com", 73);
    await requestSelfPasswordResetDef.handler(anonReq({ address: "recent@example.com" }));
    expect(await codeMails()).toHaveLength(1);
  });

  it("limits: account 3 per hour (same answer, no mail beyond)", async () => {
    await seedHolder();
    for (let i = 0; i < 4; i++) await requestSelfPasswordResetDef.handler(anonReq({ address: ALIAS }));
    expect(await codeMails()).toHaveLength(3);
  });

  it("code: other anonymous session refused, 5 wrong tries lock it", async () => {
    await seedHolder();
    const r = await requestSelfPasswordResetDef.handler(anonReq({ address: ALIAS }, "anon-1"));
    const code = (await codeMails())[0].data.code as string;
    await expectReason(verifySelfPasswordResetDef.handler(anonReq({ requestId: r.requestId, code }, "anon-2")), "code_invalid");
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) await expectReason(verifySelfPasswordResetDef.handler(anonReq({ requestId: r.requestId, code: wrong }, "anon-1")), "code_invalid");
    await expectReason(verifySelfPasswordResetDef.handler(anonReq({ requestId: r.requestId, code }, "anon-1")), "code_locked");
  });

  it("a reset (epoch + alias released) after the code kills the proof; a proof from another session is refused", async () => {
    await seedHolder();
    const { proof } = await requestAndProof(ALIAS);
    await expectReason(completeSelfPasswordResetDef.handler(anonReq({ proof, newPassword: "a fresh pass phrase" }, "anon-2")), "link_invalid");
    await db.runTransaction(async (tx) => {
      const rel = await prepareReleaseAllAliasesTx(tx, "dept-a");
      rel.apply();
      tx.update(db.doc("users/dept-a"), { credentialControl: { epoch: 1, opId: null } });
    });
    await expectReason(completeSelfPasswordResetDef.handler(anonReq({ proof, newPassword: "a fresh pass phrase" })), "link_invalid");
  });

  it("a newer request voids an unused proof; a password change in between kills it too", async () => {
    const uid = await seedHolder();
    const first = await requestAndProof(ALIAS);
    await requestSelfPasswordResetDef.handler(anonReq({ address: ALIAS }));
    await expectReason(completeSelfPasswordResetDef.handler(anonReq({ proof: first.proof, newPassword: "a fresh pass phrase" })), "link_invalid");
    const second = await requestAndProof(ALIAS);
    await db.doc("users/dept-a").update({ authUid: "uid-other" });
    await db.doc("authAccounts/uid-other").set({ accountId: "dept-a", accountType: "dept", scopeCode: "10.1", status: "active", createdFor: "test" });
    await expectReason(completeSelfPasswordResetDef.handler(anonReq({ proof: second.proof, newPassword: "a fresh pass phrase" })), "link_invalid");
    void uid;
  });

  it("clears mustChange (admin-set password) and refuses the default password", async () => {
    const uid = await seedHolder();
    await db.doc(`authAccounts/${uid}`).update({ mustChange: true, mustChangeUntil: Timestamp.fromMillis(Date.now() + 86400_000), origin: "admin_set" });
    const { proof } = await requestAndProof(ALIAS);
    await expectReason(completeSelfPasswordResetDef.handler(anonReq({ proof, newPassword: "epc123" })), "password_is_default");
    await completeSelfPasswordResetDef.handler(anonReq({ proof, newPassword: "a fresh pass phrase" }));
    const u = await user("dept-a");
    expect(await authAccount(u.authUid)).toMatchObject({ mustChange: false, origin: "reset_link" });
    await expect(requireStaff(fakeRequest({}, staffToken(u.authUid)))).resolves.toBeTruthy();
  });
});

describe("login alias change (9.14.7, 9.14.9)", () => {
  beforeEach(async () => {
    await resetEmulators();
    vi.mocked(adminTotpOff).mockReturnValue(false);
  });

  it("change with a code: old and new address told, changedAt set, self reset refused for 72 hours", async () => {
    const uid = await seedHolder();
    const s = await startLoginAliasChangeDef.handler(staffReq({ email: "New.Mail@Example.com" }, uid));
    expect(s.email).toBe("new.mail@example.com");
    const code = (await lastMail("login_alias_code")).data.code;
    expect((await getMyLoginAliasDef.handler(staffReq({}, uid))).change?.requestId).toBe(s.requestId);
    await expectReason(verifyLoginAliasChangeDef.handler(staffReq({ requestId: s.requestId, code: code === "000000" ? "111111" : "000000" }, uid)), "code_invalid");
    expect(await verifyLoginAliasChangeDef.handler(staffReq({ requestId: s.requestId, code }, uid))).toEqual({ status: "changed" });
    const u = await user("dept-a");
    expect(u.loginAlias).toMatchObject({ email: "new.mail@example.com" });
    expect(u.loginAlias.changedAt).toBeTruthy();
    const changed = await mailsOfType("login_alias_changed");
    expect(changed.map((m) => [m.to[0].email, m.data.change]).sort()).toEqual([
      [ALIAS, "replaced"],
      ["new.mail@example.com", "added"],
    ]);
    const me = await getMyLoginAliasDef.handler(staffReq({}, uid));
    expect(me).toMatchObject({ alias: { email: "new.mail@example.com" }, recentlyChanged: true, change: null });
    // Self reset: same answer, no code (72 hours).
    await requestSelfPasswordResetDef.handler(anonReq({ address: "new.mail@example.com" }));
    expect(await codeMails()).toHaveLength(0);
    // Old address no longer names the account.
    await requestSelfPasswordResetDef.handler(anonReq({ address: ALIAS }));
    expect(await codeMails()).toHaveLength(0);
  });

  it("needs a recent re-auth; own login id is refused", async () => {
    const uid = await seedHolder();
    const old = Math.floor(Date.now() / 1000) - 3600;
    await expectReason(startLoginAliasChangeDef.handler(staffReq({ email: "x@example.com" }, uid, { authTimeSec: old })), "reauth_required");
    await expectReason(startLoginAliasChangeDef.handler(staffReq({ email: L("dept-a") }, uid)), "same_as_login_id");
  });

  it("conflict is told only after the code, with public facts only", async () => {
    await seedOrg({ code: "10", chairId: "chair-10" }, [{ code: "10.1", leaderId: "dept-a" }, { code: "10.2", leaderId: "dept-b" }]);
    const uid = await seedHolder();
    await seedActiveAccount("dept-b", "dept", "10.2", { holderName: "Secret Person" });
    await reserveLoginId("dept-b");
    await seedAlias("dept-b", "taken@example.com");
    const s = await startLoginAliasChangeDef.handler(staffReq({ email: "taken@example.com" }, uid));
    const code = (await lastMail("login_alias_code")).data.code;
    const r = await verifyLoginAliasChangeDef.handler(staffReq({ requestId: s.requestId, code }, uid));
    expect(r.status).toBe("conflict");
    expect((r as any).conflict).toEqual({ label: "dept-b", accountType: "dept", state: "active", kind: "alias" });
    expect(JSON.stringify(r)).not.toContain("Secret Person");
    expect(typeof (r as any).releaseProof).toBe("string");
    expect((await user("dept-a")).loginAlias.email).toBe(ALIAS);
    expect((await user("dept-b")).loginAlias.email).toBe("taken@example.com");
  });

  it("holder removes; admin removes with a reason; both tell the address", async () => {
    const uid = await seedHolder();
    await removeLoginAliasDef.handler(staffReq({}, uid));
    expect((await user("dept-a")).loginAlias).toBeNull();
    expect((await db.collection("loginIds").where("email", "==", ALIAS).get()).size).toBe(0);
    expect((await lastMail("login_alias_changed")).data).toMatchObject({ change: "removed", by: "self" });
    await expectReason(removeLoginAliasDef.handler(staffReq({}, uid)), "no_login_alias");

    const adminUid = await seedActiveAccount("admin-1", "admin", null);
    await seedAlias("dept-a", "again@example.com");
    await expectReason(adminRemoveLoginAliasDef.handler(staffReq({ accountId: "dept-a", reason: "x" }, adminUid, { totp: true })), "reason_required");
    await adminRemoveLoginAliasDef.handler(staffReq({ accountId: "dept-a", reason: "담당자 요청으로 삭제" }, adminUid, { totp: true }));
    expect((await user("dept-a")).loginAlias).toBeNull();
    expect((await lastMail("login_alias_changed")).data).toMatchObject({ change: "removed", by: "admin" });
    const audit = await db.collection("auditLogs").where("action", "==", "login_alias.admin_remove").get();
    expect(audit.size).toBe(1);
  });

  it("9.7 approver path: a recently changed alias is not accepted (request by alias, delivery to it)", async () => {
    await seedOrg({ code: "10", chairId: "chair-10" }, [{ code: "10.1", leaderId: "dept-a" }]);
    const chairUid = await seedActiveAccount("chair-10", "chair", "10");
    await seedActiveAccount("dept-a", "dept", "10.1");
    await reserveLoginId("dept-a");
    await seedAlias("dept-a", ALIAS, 5);
    await addVerifiedNotifyEmail("dept-a", ALIAS);
    await requestPasswordResetDef.handler(fakeRequest({ loginId: ALIAS }));
    expect((await db.collection("registrationRequests").get()).size).toBe(0);
    await requestPasswordResetDef.handler(fakeRequest({ loginId: L("dept-a") }));
    const reqDoc = (await db.collection("registrationRequests").get()).docs[0];
    const emailId = (await db.collection("users/dept-a/notifyEmails").get()).docs[0].id;
    await expectReason(
      decidePasswordResetDef.handler(staffReq({ requestId: reqDoc.id, decision: "approve", method: "전화로 확인", emailId }, chairUid)),
      "recent_login_alias",
    );
  });
});
