// 9.2 initial login, 9.5 registration request -> approval -> completion (9.11 new login), redirect auto-clear (6.3).
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/mail/contract", () => ({ reexpandNoRecipientEvents: vi.fn(async () => undefined) }));

import { db } from "../../src/lib/firebase";
import { requireStaff } from "../../src/lib/session";
import { initialLoginDef, getLoginEmailDef } from "../../src/accounts/login";
import {
  decideRegistrationDef,
  listRegistrationRequestsDef,
  resendRegistrationLinkDef,
  sendRegistrationEmailCodeDef,
  submitRegistrationDef,
  verifyRegistrationEmailDef,
  expireStaleRegistrations,
} from "../../src/accounts/registration";
import { completeRegistrationDef } from "../../src/accounts/credentialFns";
import { reexpandNoRecipientEvents } from "../../src/mail/contract";
import { resetEmulators, seedActiveAccount, staffToken, fakeRequest } from "../helpers";
import { anonReq, authAccount, expectReason, initialLoginWithCode, L, lastMail, mailsOfType, noAuthReq, reserveLoginId, rid, seedOrg, seedUnregistered, setPolicy, signLink, staffReq, user } from "./util";

const LEADER = "new-life";
const CHAIR = "evangelism-chair";

async function applyFor(accountId: string, emails = ["hong@example.com"], ip = "198.51.100.1") {
  const login = await initialLoginWithCode(L(accountId).toUpperCase(), accountId, ip);
  for (const email of emails) {
    await sendRegistrationEmailCodeDef.handler(anonReq({ token: login.token, email }));
    const code = (await lastMail("notify_email_code")).data.code;
    await verifyRegistrationEmailDef.handler(anonReq({ token: login.token, email, code }));
  }
  const sub = await submitRegistrationDef.handler(anonReq({ token: login.token, name: "홍길동", phone: "4085551234", emails }));
  return { token: login.token, requestId: sub.requestId };
}

describe("registration flow", () => {
  let chairUid: string;
  beforeEach(async () => {
    await resetEmulators();
    await seedOrg({ code: "10", chairId: CHAIR }, [{ code: "10.1", leaderId: LEADER }, { code: "10.2", leaderId: "training" }]);
    chairUid = await seedActiveAccount(CHAIR, "chair", "10");
    await reserveLoginId(CHAIR);
    await seedActiveAccount("training", "dept", "10.2");
    await seedUnregistered(LEADER, "dept", "10.1");
    await setPolicy("dev_open");
    vi.mocked(reexpandNoRecipientEvents).mockClear();
  });

  it("initial login: account-code password only, counts failures, locks at 5, same answer for everything", async () => {
    const shape = (r: any) => ({ keys: Object.keys(r).sort(), idLen: r.challengeId.length, message: r.message });
    const ghost = await initialLoginDef.handler(noAuthReq({ loginId: "nobody@kepc.org", password: "nobody" }));
    for (let i = 0; i < 5; i++) {
      const r = await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: "wrong" }, `10.0.0.${i}`));
      expect(shape(r)).toEqual(shape(ghost));
    }
    expect((await user(LEADER)).initialLoginFailures).toBe(5);
    // (per-account limit is 5 an hour; clear it to show the lock itself)
    await Promise.all((await db.collection("rateLimits").get()).docs.map((d) => d.ref.delete()));
    await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }, "10.0.1.1"));
    expect(await mailsOfType("initial_login_code")).toHaveLength(0);
  });

  it("initial login refused after the 14-day window (no code mail)", async () => {
    await db.doc(`users/${LEADER}`).update({ initialLoginUntil: new Date(Date.now() - 1000) });
    await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }));
    expect(await mailsOfType("initial_login_code")).toHaveLength(0);
  });

  it("submit -> chair approves -> link completes with a new login; redirect is auto-cleared", async () => {
    await db.doc("departments/10.1").update({ redirect: { toDeptCode: "10.2", toId: "training", reason: "미선출 기간" }, redirectVersion: 3 });
    const { requestId } = await applyFor(LEADER, ["hong@example.com", "hong2@example.com"]);
    expect((await user(LEADER)).status).toBe("pending_approval");
    const reqMail = await lastMail("registration_request");
    expect(reqMail.to).toEqual([{ kind: "account", accountId: CHAIR, holderRound: 1 }]);

    // The chair sees it and approves; an unrelated dept leader cannot.
    const list = await listRegistrationRequestsDef.handler(staffReq({}, chairUid));
    expect(list.requests.map((r: any) => [r.requestId, r.canDecide])).toEqual([[requestId, true]]);
    await expectReason(
      decideRegistrationDef.handler(staffReq({ requestId, decision: "approve", method: "대면", deliveryEmail: "hong@example.com" }, "uid-training")),
      "wrong_account_type",
    );
    await decideRegistrationDef.handler(staffReq({ requestId, decision: "approve", method: "대면 확인", deliveryEmail: "hong@example.com" }, chairUid));
    const approved = await lastMail("registration_approved");
    expect(approved.to).toEqual([{ kind: "address", email: "hong@example.com" }]);
    expect(JSON.stringify(approved.data)).not.toMatch(/\.[A-Za-z0-9_-]{20,}\./); // no token in the event
    const token = signLink(approved.data.link);

    await expectReason(completeRegistrationDef.handler(noAuthReq({ requestId: rid(), token, newPassword: "short" })), "password_too_short");
    const done = await completeRegistrationDef.handler(noAuthReq({ requestId: rid(), token, newPassword: "correct horse battery" }));
    expect(done.stage).toBe("done");

    const u = await user(LEADER);
    expect(u.status).toBe("active");
    expect(u.authUid).toMatch(/^[0-9a-f]{28}$/);
    expect((await authAccount(u.authUid)).status).toBe("active");
    // The new login works with requireStaff and getLoginEmail returns its internal address.
    await expect(requireStaff(fakeRequest({}, staffToken(u.authUid)))).resolves.toMatchObject({ accountId: LEADER });
    const le = await getLoginEmailDef.handler(noAuthReq({ loginId: L(LEADER) }));
    expect(le.email).toBe(`${u.authUid}@accounts.invalid`);
    // Applicant emails (login mail + personal) became verified notify emails, the login mail marked as such,
    // and no_recipient events were re-expanded.
    const emails = await db.collection(`users/${LEADER}/notifyEmails`).get();
    expect(emails.docs.map((d) => [d.get("email"), d.get("status"), d.get("loginMail") === true]).sort()).toEqual([
      ["hong2@example.com", "verified", false],
      ["hong@example.com", "verified", false],
      [L(LEADER), "verified", true],
    ]);
    expect(reexpandNoRecipientEvents).toHaveBeenCalledWith(LEADER);
    // Holder round record and redirect auto-clear (Q16).
    const holder = (await db.doc(`users/${LEADER}/holders/1`).get()).data()!;
    expect(holder.holderName).toBe("홍길동");
    expect(holder.method).toBe("대면 확인");
    const dept = (await db.doc("departments/10.1").get()).data()!;
    expect(dept.redirect).toBeNull();
    expect(dept.redirectVersion).toBe(4);
    const rc = await lastMail("redirect_changed");
    expect(rc.data.action).toBe("auto_cleared");
    expect(rc.to[0]).toMatchObject({ kind: "account", accountId: "training" });

    // The link is single-use.
    await expectReason(completeRegistrationDef.handler(noAuthReq({ requestId: rid(), token, newPassword: "another good passphrase" })), "link_invalid");
  });

  it("resend invalidates the earlier link; reject sends the account back to unregistered", async () => {
    const { requestId } = await applyFor(LEADER);
    await decideRegistrationDef.handler(staffReq({ requestId, decision: "approve", method: "교회 연락처로 전화", deliveryEmail: "hong@example.com" }, chairUid));
    const first = signLink((await lastMail("registration_approved")).data.link);
    await resendRegistrationLinkDef.handler(staffReq({ requestId }, chairUid));
    const all = await mailsOfType("registration_approved");
    expect(all).toHaveLength(2);
    await expectReason(completeRegistrationDef.handler(noAuthReq({ requestId: rid(), token: first, newPassword: "correct horse battery" })), "link_invalid");

    // New request on another account, rejected with a reason.
    await seedUnregistered("other-dept", "dept", "10.1");
    const r2 = await applyFor("other-dept", ["x@example.com"], "198.51.100.2");
    await expectReason(decideRegistrationDef.handler(staffReq({ requestId: r2.requestId, decision: "reject", reason: "짧음" }, chairUid)), "reason_required");
    await decideRegistrationDef.handler(staffReq({ requestId: r2.requestId, decision: "reject", reason: "선출된 담당자가 아닙니다" }, chairUid));
    const o = await user("other-dept");
    expect(o.status).toBe("unregistered");
    expect(o.holderName).toBeNull();
    // Rejection goes to every address the applicant verified (the login mail and the personal one).
    expect((await mailsOfType("registration_rejected")).map((m) => m.to[0].email).sort()).toEqual([L("other-dept"), "x@example.com"].sort());
    // The old register token no longer works (request number moved).
    await expectReason(submitRegistrationDef.handler(anonReq({ token: r2.token, name: "누구", phone: "4085550000", emails: ["x@example.com"] })), "register_token_invalid");
  });

  it("approval requires a recent re-auth and an applicant-verified delivery address", async () => {
    const { requestId } = await applyFor(LEADER);
    const old = Math.floor(Date.now() / 1000) - 600;
    await expectReason(
      decideRegistrationDef.handler(staffReq({ requestId, decision: "approve", method: "대면", deliveryEmail: "hong@example.com" }, chairUid, { authTimeSec: old })),
      "reauth_required",
    );
    await expectReason(
      decideRegistrationDef.handler(staffReq({ requestId, decision: "approve", method: "대면", deliveryEmail: "evil@example.com" }, chairUid)),
      "delivery_email_invalid",
    );
  });

  it("unverified applicant email cannot be submitted; register token is not a Firebase session", async () => {
    const login = await initialLoginWithCode(L(LEADER), LEADER);
    await expectReason(
      submitRegistrationDef.handler(anonReq({ token: login.token, name: "홍길동", phone: "4085551234", emails: ["nope@example.com"] })),
      "email_not_verified",
    );
    // submitRegistration needs an anonymous session, never a staff one.
    await expectReason(submitRegistrationDef.handler(staffReq({ token: login.token, name: "a", phone: "4085551234", emails: ["a@b.co"] }, chairUid)), "anonymous_required");
  });

  it("finance registration bumps roles/finance.activeAccounts; dept requests escalate to admins when the chair is inactive", async () => {
    await seedUnregistered("finance", "finance", null);
    const adminUid = await seedActiveAccount("admin", "admin", null);
    await db.doc("settings/admins").set({ active: ["admin"] });
    const { requestId } = await applyFor("finance", ["fin@example.com"], "198.51.100.3");
    expect((await lastMail("registration_request")).to).toEqual([{ kind: "admins" }]);
    await decideRegistrationDef.handler(staffReq({ requestId, decision: "approve", method: "대면", deliveryEmail: "fin@example.com" }, adminUid, { totp: true }));
    const token = signLink((await lastMail("registration_approved")).data.link);
    await completeRegistrationDef.handler(noAuthReq({ requestId: rid(), token, newPassword: "money keeper phrase 1" }));
    expect((await db.doc("roles/finance").get()).get("activeAccounts")).toBe(1);

    // Chair not active -> the dept request goes to admins and an admin can decide it.
    await db.doc(`users/${CHAIR}`).update({ status: "unregistered", authUid: null });
    const r2 = await applyFor(LEADER, ["l@example.com"], "198.51.100.4");
    expect((await lastMail("registration_request")).to).toEqual([{ kind: "admins" }]);
    await decideRegistrationDef.handler(staffReq({ requestId: r2.requestId, decision: "approve", method: "대면", deliveryEmail: "l@example.com" }, adminUid, { totp: true }));
  });

  it("7-day expiry voids the request and returns the account to unregistered", async () => {
    const { requestId } = await applyFor(LEADER);
    await db.doc(`registrationRequests/${requestId}`).update({ createdAt: new Date(Date.now() - 8 * 86400_000) });
    expect(await expireStaleRegistrations()).toBe(1);
    expect((await user(LEADER)).status).toBe("unregistered");
    expect((await db.doc(`registrationRequests/${requestId}`).get()).get("status")).toBe("expired");
  });
});
