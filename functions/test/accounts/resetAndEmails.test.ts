import { pacificDate } from "../../src/shared/time";
// 9.7 password reset (approver + verified email / recovery address), 9.8 notify emails, getLoginEmail, cleanup jobs.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/mail/contract", () => ({ reexpandNoRecipientEvents: vi.fn(async () => undefined) }));

import { auth, db, Timestamp } from "../../src/lib/firebase";
import { adminSendPasswordResetLinkDef, decidePasswordResetDef, requestPasswordResetDef, verifyRecoveryCodeDef } from "../../src/accounts/passwordReset";
import { completePasswordResetDef, changePasswordDef } from "../../src/accounts/credentialFns";
import { addNotifyEmailDef, removeNotifyEmailDef, verifyNotifyEmailDef, listMyNotifyEmailsDef, adminRemoveNotifyEmailDef, updateMyProfileDef } from "../../src/accounts/profile";
import { expireStaleRegistrations, listRegistrationRequestsDef, RESET_EXPIRE_GRACE_MS } from "../../src/accounts/registration";
import { RESET_LINK_HOURS } from "../../src/accounts/passwordReset";
import { getLoginEmailDef, LOGIN_EMAIL_MIN_MS } from "../../src/accounts/login";
import { hasOpenDraft, runCleanupAnonymousUsers, runCleanupAuthAccounts } from "../../src/accounts/cleanup";
import { draftRef, newDraftDoc } from "../../src/claimant/drafts";
import { authOps } from "../../src/accounts/authOps";
import { reexpandNoRecipientEvents } from "../../src/mail/contract";
import { resetEmulators, seedActiveAccount, addVerifiedNotifyEmail } from "../helpers";
import { authAccount, expectReason, L, lastMail, mailsOfType, noAuthReq, reserveLoginId, rid, seedOrg, signLink, staffReq, user } from "./util";

let adminUid: string;
let chairUid: string;

describe("password reset, notify emails, login email, cleanup", () => {
  beforeEach(async () => {
    await resetEmulators();
    adminUid = await seedActiveAccount("admin", "admin", null);
    await db.doc("settings/admins").set({ active: ["admin"] });
    await seedOrg({ code: "10", chairId: "ev-chair" }, [{ code: "10.1", leaderId: "lead-a" }]);
    chairUid = await seedActiveAccount("ev-chair", "chair", "10");
  });
  afterEach(() => vi.restoreAllMocks());

  it("reset: same answer for unknown ids; chair approves to a verified email; deleting that email kills the link", async () => {
    const oldUid = await seedActiveAccount("lead-a", "dept", "10.1");
    await addVerifiedNotifyEmail("lead-a", "kim@example.com");
    await reserveLoginId("lead-a");
    expect(await requestPasswordResetDef.handler(noAuthReq({ loginId: "no-such-id@kepc.org" }))).toEqual({ received: true });
    // The bare account code is not a login id (2.2): nothing happens, same answer.
    expect(await requestPasswordResetDef.handler(noAuthReq({ loginId: "lead-a" }))).toEqual({ received: true });
    expect(await mailsOfType("password_reset_request")).toHaveLength(0);
    expect(await requestPasswordResetDef.handler(noAuthReq({ loginId: L("LEAD-A").toUpperCase() }))).toEqual({ received: true });
    expect((await lastMail("password_reset_request")).to).toEqual([{ kind: "account", accountId: "ev-chair", holderRound: 1 }]);
    const list = await listRegistrationRequestsDef.handler(staffReq({}, chairUid));
    const req = list.requests[0];
    expect(req.kind).toBe("password_reset");
    const emailId = req.accountEmails[0].emailId;
    await decidePasswordResetDef.handler(staffReq({ requestId: req.requestId, decision: "approve", method: "교회 연락처로 전화", emailId }, chairUid));
    const mail = await lastMail("password_reset_link");
    expect(mail.to).toEqual([{ kind: "address", email: "kim@example.com" }]);
    const token = signLink(mail.data.link);

    // Removing the address the link went to invalidates the link (9.8).
    const leadUid = (await user("lead-a")).authUid;
    await removeNotifyEmailDef.handler(staffReq({ emailId }, leadUid));
    await expectReason(completePasswordResetDef.handler(noAuthReq({ requestId: rid(), token, newPassword: "fresh new phrase" })), "link_invalid");
    expect((await user("lead-a")).authUid).toBe(oldUid);
    // The request itself is voided (so a still-queued link mail can be dropped at send time) and leaves the inbox.
    expect((await db.doc(`registrationRequests/${req.requestId}`).get()).get("status")).toBe("superseded");
    expect((await listRegistrationRequestsDef.handler(staffReq({}, chairUid))).requests).toHaveLength(0);
  });

  it("approved resets whose link can no longer be used expire in the daily job and leave the inbox", async () => {
    await seedActiveAccount("lead-a", "dept", "10.1");
    await addVerifiedNotifyEmail("lead-a", "kim@example.com");
    const emails = await db.collection("users/lead-a/notifyEmails").get();
    const sent = await adminSendPasswordResetLinkDef.handler(staffReq({ accountId: "lead-a", method: "대면", emailId: emails.docs[0].id }, adminUid, { totp: true }));
    await reserveLoginId("lead-a");
    await requestPasswordResetDef.handler(noAuthReq({ loginId: L("lead-a") })); // a pending one stays
    expect(await expireStaleRegistrations()).toBe(0);
    const later = Date.now() + (RESET_LINK_HOURS * 3600_000 + RESET_EXPIRE_GRACE_MS) + 60_000;
    expect(await expireStaleRegistrations(later)).toBe(1);
    expect((await db.doc(`registrationRequests/${sent.requestId}`).get()).get("status")).toBe("expired");
    const inbox = await listRegistrationRequestsDef.handler(staffReq({}, adminUid, { totp: true }));
    expect(inbox.requests.map((r: any) => r.status)).toEqual(["pending"]);
  });

  it("reset completes as a new login; the link is single use", async () => {
    const oldUid = await seedActiveAccount("lead-a", "dept", "10.1");
    await addVerifiedNotifyEmail("lead-a", "kim@example.com");
    const emails = await db.collection("users/lead-a/notifyEmails").get();
    await adminSendPasswordResetLinkDef.handler(staffReq({ accountId: "lead-a", method: "대면", emailId: emails.docs[0].id }, adminUid, { totp: true }));
    const token = signLink((await lastMail("password_reset_link")).data.link);
    const r = await completePasswordResetDef.handler(noAuthReq({ requestId: rid(), token, newPassword: "fresh new phrase" }));
    expect(r.stage).toBe("done");
    expect((await user("lead-a")).authUid).not.toBe(oldUid);
    expect((await authAccount(oldUid)).status).toBe("retired");
    await expectReason(completePasswordResetDef.handler(noAuthReq({ requestId: rid(), token, newPassword: "fresh new phrase 2" })), "link_invalid");
  });

  it("no verified email: admin enters a recovery address, code first, then the link", async () => {
    await seedActiveAccount("lead-a", "dept", "10.1");
    await reserveLoginId("lead-a");
    await expectReason(
      adminSendPasswordResetLinkDef.handler(staffReq({ accountId: "lead-a", method: "대면", recoveryEmail: "kim@example.com" }, chairUid)),
      "wrong_account_type",
    );
    await adminSendPasswordResetLinkDef.handler(staffReq({ accountId: "lead-a", method: "대면", recoveryEmail: "kim@example.com" }, adminUid, { totp: true }));
    expect(await mailsOfType("password_reset_link")).toHaveLength(0);
    const code = (await lastMail("notify_email_code")).data.code;
    await expectReason(verifyRecoveryCodeDef.handler(noAuthReq({ loginId: L("lead-a"), code: "000000" === code ? "111111" : "000000" })), "code_invalid");
    await verifyRecoveryCodeDef.handler(noAuthReq({ loginId: L("lead-a"), code }));
    const token = signLink((await lastMail("password_reset_link")).data.link);
    // The recovery address is not stored as a notify email.
    expect((await db.collection("users/lead-a/notifyEmails").get()).size).toBe(0);
    expect((await completePasswordResetDef.handler(noAuthReq({ requestId: rid(), token, newPassword: "fresh new phrase" }))).stage).toBe("done");
  });

  it("notify emails: code verify, 5 limit, re-expansion, admin removal with reason; profile change is recorded", async () => {
    const uid = await seedActiveAccount("lead-a", "dept", "10.1");
    const added = await addNotifyEmailDef.handler(staffReq({ email: " Kim@Example.com " }, uid));
    const code = (await lastMail("notify_email_code")).data.code;
    await expectReason(verifyNotifyEmailDef.handler(staffReq({ emailId: added.emailId, code: code === "123456" ? "654321" : "123456" }, uid)), "code_invalid");
    await verifyNotifyEmailDef.handler(staffReq({ emailId: added.emailId, code }, uid));
    expect(reexpandNoRecipientEvents).toHaveBeenCalledWith("lead-a");
    const list = await listMyNotifyEmailsDef.handler(staffReq({}, uid));
    expect(list.emails).toMatchObject([{ email: "kim@example.com", status: "verified" }]);
    await expectReason(addNotifyEmailDef.handler(staffReq({ email: "kim@example.com" }, uid)), "email_exists");
    for (let i = 2; i <= 5; i++) await addNotifyEmailDef.handler(staffReq({ email: `k${i}@example.com` }, uid));
    await expectReason(addNotifyEmailDef.handler(staffReq({ email: "k6@example.com" }, uid)), "email_limit");
    // Needs a recent re-auth.
    await expectReason(addNotifyEmailDef.handler(staffReq({ email: "z@example.com" }, uid, { authTimeSec: Math.floor(Date.now() / 1000) - 900 })), "reauth_required");

    await expectReason(adminRemoveNotifyEmailDef.handler(staffReq({ accountId: "lead-a", emailId: added.emailId, reason: "반송" }, adminUid, { totp: true })), "reason_required");
    await adminRemoveNotifyEmailDef.handler(staffReq({ accountId: "lead-a", emailId: added.emailId, reason: "메일 반송됨" }, adminUid, { totp: true }));
    expect((await lastMail("notify_email_removed")).data).toMatchObject({ by: "admin" });

    await updateMyProfileDef.handler(staffReq({ holderName: "김새이름", holderPhone: "4085550001" }, uid));
    expect((await user("lead-a")).holderName).toBe("김새이름");
    const h = (await db.doc("users/lead-a/holders/1").get()).data()!;
    expect(h.nameHistory[0]).toMatchObject({ to: "김새이름" });
  });

  it("getLoginEmail: stable fake for unknown/unlinked ids, real address for active ones, minimum response time", async () => {
    const uid = await seedActiveAccount("lead-a", "dept", "10.1");
    await reserveLoginId("lead-a");
    const t0 = Date.now();
    const a = await getLoginEmailDef.handler(noAuthReq({ loginId: "ghost-account@kepc.org" }));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(LOGIN_EMAIL_MIN_MS - 5);
    const b = await getLoginEmailDef.handler(noAuthReq({ loginId: "GHOST-account@kepc.org" }));
    expect(a.email).toBe(b.email);
    expect(a.email).toMatch(/^[0-9a-f]{28}@accounts\.invalid$/);
    expect((await getLoginEmailDef.handler(noAuthReq({ loginId: L("Lead-A") }))).email).toBe(`${uid}@accounts.invalid`);
    // Full address only: the account code alone is an unknown id.
    expect((await getLoginEmailDef.handler(noAuthReq({ loginId: "lead-a" }))).email).not.toBe(`${uid}@accounts.invalid`);
    await db.doc("users/lead-a").update({ status: "resetting", authUid: null });
    expect((await getLoginEmailDef.handler(noAuthReq({ loginId: L("lead-a") }))).email).toMatch(/^[0-9a-f]{28}@accounts\.invalid$/);
  });

  it("cleanupAuthAccounts: expired op -> reclaiming -> delete stray Auth users; retired logins disabled; email mismatch quarantined", async () => {
    const uid = await seedActiveAccount("lead-a", "dept", "10.1", { createAuthUser: true });
    // A change-password op whose switch never happened (response lost), then expired.
    const spy = vi.spyOn(authOps, "createLoginUser");
    spy.mockImplementationOnce(async (u, p, v) => {
      await auth.createUser({ uid: u, email: `${u}@accounts.invalid`, password: p, emailVerified: v });
      throw Object.assign(new Error("lost response"), { code: "auth/internal-error" });
    });
    await expect(changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "a much better pass" }, uid))).rejects.toThrow();
    const op = (await db.collection("credentialOps").get()).docs[0];
    const strayUid = op.get("attempts")[0].uid;
    expect(await authOps.exists(strayUid)).toBe(true);
    await op.ref.update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });

    // Daily run only: on the 1st (Pacific) the monthly full reconciliation also runs, so move off day 1.
    const dailyNow = notFirstOfMonth(Date.now());
    const r = await runCleanupAuthAccounts({ nowMs: dailyNow });
    expect(r.opsExpired).toBe(1);
    expect(r.usersDeleted).toBe(1);
    expect(await authOps.exists(strayUid)).toBe(false);
    expect((await user("lead-a")).credentialControl.opId).toBeNull();
    expect((await user("lead-a")).authUid).toBe(uid); // the current login is untouched

    // Auth email changed through the SDK -> daily check quarantines the account.
    await auth.updateUser(uid, { email: "me@gmail.com" });
    const r2 = await runCleanupAuthAccounts({ nowMs: dailyNow });
    expect(r2.emailMismatches).toEqual(["lead-a"]);
    expect((await user("lead-a")).status).toBe("resetting");
    expect((await authAccount(uid)).status).toBe("retired");
    expect((await auth.getUser(uid)).disabled).toBe(true);
  });

  it("monthly reconciliation leaves anonymous and active users, flags unknown ones", async () => {
    const uid = await seedActiveAccount("lead-a", "dept", "10.1", { createAuthUser: true });
    await auth.createUser({ uid: "stranger", email: "stranger@example.com", password: "whatever123" });
    await auth.createUser({ uid: "anon-1" });
    const r = await runCleanupAuthAccounts({ full: true });
    expect(r.investigate).toEqual(["stranger"]);
    expect(await authOps.exists("stranger")).toBe(true);
    expect(await authOps.exists("anon-1")).toBe(true);
    expect(await authOps.exists(uid)).toBe(true);
  });

  it("cleanupAnonymousUsers keeps idle users with an open draft of any kind (claimant DraftDoc fields)", async () => {
    const far = { expiresAt: Timestamp.fromMillis(Date.now() + 40 * 86400_000) };
    for (const uid of ["anon-old", "anon-new", "anon-rev", "anon-cancel", "anon-submitted", "anon-void", "anon-expired", "anon-other"]) {
      await auth.createUser({ uid });
    }
    await draftRef("d_new0000000001").set(newDraftDoc("new", "anon-new", "c_aaaaaaaaaaaaaaa", far));
    await draftRef("d_rev0000000001").set(newDraftDoc("revision", "anon-rev", "c_bbbbbbbbbbbbbbb", { ...far, baseRound: 1 }));
    await draftRef("d_can0000000001").set(newDraftDoc("cancel", "anon-cancel", "c_ccccccccccccccc", far));
    await draftRef("d_sub0000000001").set(newDraftDoc("new", "anon-submitted", "c_ddddddddddddddd", { ...far, status: "submitted", submittedAt: Timestamp.now() }));
    await draftRef("d_void000000001").set(newDraftDoc("revision", "anon-void", "c_eeeeeeeeeeeeeee", { ...far, status: "void" }));
    // Default 48-hour expiry: open but expired 31 days later.
    await draftRef("d_exp0000000001").set(newDraftDoc("new", "anon-expired", "c_fffffffffffffff"));
    // A draft owned by someone else never protects anon-other.
    await draftRef("d_oth0000000001").set(newDraftDoc("new", "someone-else", "c_ggggggggggggggg", far));

    const future = Date.now() + 31 * 86400_000;
    const r = await runCleanupAnonymousUsers({ nowMs: future });
    for (const uid of ["anon-new", "anon-rev", "anon-cancel"]) expect(await authOps.exists(uid)).toBe(true);
    for (const uid of ["anon-old", "anon-submitted", "anon-void", "anon-expired", "anon-other"]) expect(await authOps.exists(uid)).toBe(false);
    expect(r).toEqual({ deleted: 5, kept: 3 });
    expect(await hasOpenDraft("anon-rev", future)).toBe(true);
    expect(await hasOpenDraft("anon-expired", future)).toBe(false);

    // Run now: everyone left was active within 30 days, nothing is deleted.
    const r0 = await runCleanupAnonymousUsers();
    expect(r0.deleted).toBe(0);
  });

  it("cleanupAnonymousUsers re-checks drafts right before deleting (draft created during the run)", async () => {
    await auth.createUser({ uid: "anon-race" });
    const future = Date.now() + 31 * 86400_000;
    const real = auth.getUser.bind(auth);
    // The first draft check passes; a draft appears before the re-check (simulated inside the user re-fetch).
    vi.spyOn(auth, "getUser").mockImplementation(async (uid: string) => {
      await draftRef("d_race000000001").set(newDraftDoc("new", uid, "c_hhhhhhhhhhhhhhh", { expiresAt: Timestamp.fromMillis(future + 86400_000) }));
      return real(uid);
    });
    const r = await runCleanupAnonymousUsers({ nowMs: future });
    expect(r.deleted).toBe(0);
    expect(await authOps.exists("anon-race")).toBe(true);
  });
});

/** A time on the same or next Pacific day that is never the 1st of the month (the monthly reconcile day). */
function notFirstOfMonth(ms: number): number {
  const day = Number(pacificDate(new Date(ms)).slice(8, 10));
  return day === 1 ? ms + 86_400_000 : ms;
}
