// Login ids and login mail (design 2.2, 9.2 로그인 메일 확인·운영 차단·메일함 인계 확인·확인 증명의 수명·확인 응답 유실,
// 9.3, 9.4, 9.13, 14장 "로그인 아이디·로그인 메일").
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/mail/contract", () => ({ reexpandNoRecipientEvents: vi.fn(async () => undefined) }));

import { db, Timestamp } from "../../src/lib/firebase";
import { getLoginEmailDef, getMyAccountDef, initialLoginDef, INITIAL_LOGIN_MIN_MS, VERIFY_INITIAL_MIN_MS, verifyInitialLoginDef } from "../../src/accounts/login";
import {
  defaultLoginId,
  isTemporaryFormat,
  loginIdKey,
  loginIdRef,
  migrateLoginIds,
  normalizeLoginId,
} from "../../src/accounts/loginIds";
import { adminBulkChangeLoginIdsDef, adminChangeLoginIdDef, adminConfirmMailboxHandoverDef } from "../../src/accounts/loginIdAdmin";
import { startLoginEmailCheckDef, verifyLoginEmailCheckDef } from "../../src/accounts/loginMail";
import { decideRegistrationDef, sendRegistrationEmailCodeDef, submitRegistrationDef, verifyRegistrationEmailDef } from "../../src/accounts/registration";
import { completeRegistrationDef } from "../../src/accounts/credentialFns";
import { adminCreateAccountDef, adminReissueRegistrationDef } from "../../src/accounts/admin";
import { ensureAccounts } from "../../src/accounts/create";
import { adminResetAccountDef } from "../../src/accounts/lifecycle";
import { removeNotifyEmailDef, listMyNotifyEmailsDef } from "../../src/accounts/profile";
import { adminSendPasswordResetLinkDef } from "../../src/accounts/passwordReset";
import { bootstrapAdmin, recoverAdmin } from "../../src/accounts/operator";
import { securityCodeCancelReason } from "../../src/accounts/securityMail";
import { CODE_TYPES } from "../../src/mail/recheck";
import { resetEmulators, seedActiveAccount, addVerifiedNotifyEmail } from "../helpers";
import {
  anonReq,
  expectReason,
  initialLoginWithCode,
  L,
  lastMail,
  mailsOfType,
  noAuthReq,
  reserveLoginId,
  rid,
  seedOrg,
  seedUnregistered,
  setPolicy,
  signLink,
  staffReq,
  user,
} from "./util";

const LEADER = "new-life";
const CHAIR = "evangelism-chair";
const REAL = "newlife.leader@kepc.org";
let adminUid: string;
let chairUid: string;

const adminReq = <T>(data: T, opts: { authTimeSec?: number } = {}) => staffReq(data, adminUid, { totp: true, ...opts });
const clearLimits = async () => Promise.all((await db.collection("rateLimits").get()).docs.map((d) => d.ref.delete()));
const codeMails = async (challengeId: string) => (await mailsOfType("initial_login_code")).filter((m) => m.data.challengeId === challengeId);

async function applyWithLoginMail(accountId: string, loginId = L(accountId), personal: string[] = []) {
  const v = await initialLoginWithCode(loginId, accountId);
  for (const email of personal) {
    await sendRegistrationEmailCodeDef.handler(anonReq({ token: v.token, email }));
    const code = (await lastMail("notify_email_code")).data.code;
    await verifyRegistrationEmailDef.handler(anonReq({ token: v.token, email, code }));
  }
  const sub = await submitRegistrationDef.handler(anonReq({ token: v.token, name: "홍길동", phone: "4085551234", emails: personal }));
  return { ...v, requestId: sub.requestId };
}

beforeEach(async () => {
  await resetEmulators();
  await seedOrg({ code: "10", chairId: CHAIR }, [{ code: "10.1", leaderId: LEADER }, { code: "10.2", leaderId: "training" }]);
  adminUid = await seedActiveAccount("admin", "admin", null);
  await reserveLoginId("admin");
  await db.doc("settings/admins").set({ active: ["admin"] });
  chairUid = await seedActiveAccount(CHAIR, "chair", "10");
  await reserveLoginId(CHAIR);
  await seedUnregistered(LEADER, "dept", "10.1");
  await setPolicy("dev_open");
});

describe("login id format, reservation, creation", () => {
  it("one normalization: lowercase local@domain, allowed characters only, 254 max; key is sha256 hex", () => {
    expect(normalizeLoginId("  Tech-Planning+New-Life@KEPC.org ")).toBe("tech-planning+new-life@kepc.org");
    for (const bad of ["new-life", "a b@kepc.org", "a/b@kepc.org", "a@b", "@kepc.org", "a@@kepc.org", "x@accounts.invalid", `${"a".repeat(65)}@kepc.org`, `a@${"b".repeat(250)}.org`]) {
      expect(normalizeLoginId(bad)).toBeNull();
    }
    expect(loginIdKey("a@kepc.org")).toMatch(/^[0-9a-f]{64}$/);
    expect(defaultLoginId("finance")).toBe("tech-planning+finance@kepc.org");
    expect(isTemporaryFormat("tech-planning+finance@kepc.org")).toBe(true);
    expect(isTemporaryFormat("finance@kepc.org")).toBe(false);
  });

  it("creation sets the default id + reservation in the same transaction; a taken default is a conflict", async () => {
    await db.doc("users/x-other").set({ accountId: "x-other", loginId: L("fresh-dept") });
    await loginIdRef(L("fresh-dept")).set({ accountId: "x-other", loginId: L("fresh-dept") });
    const r = await ensureAccounts(
      [
        { accountId: "ok-dept", accountType: "dept", scopeCode: "10.3", label: "부" },
        { accountId: "fresh-dept", accountType: "dept", scopeCode: "10.4", label: "부" },
      ],
      "system",
    );
    expect(r.created).toEqual(["ok-dept"]);
    expect(r.conflicts).toEqual([{ accountId: "fresh-dept", reason: "login_id_taken" }]);
    expect(await user("ok-dept")).toMatchObject({ loginId: L("ok-dept"), loginIdVersion: 1, loginIdKind: "temporary", registrationGrantNo: 1, mailboxHandover: null });
    expect((await loginIdRef(L("ok-dept")).get()).data()).toMatchObject({ accountId: "ok-dept", loginId: L("ok-dept") });
    // No notify email is registered at creation (2.2: nothing becomes verified without a code).
    expect((await db.collection("users/ok-dept/notifyEmails").get()).size).toBe(0);

    await adminCreateAccountDef.handler(adminReq({ accountType: "finance", accountId: "finance-2" }));
    expect((await loginIdRef(L("finance-2")).get()).get("accountId")).toBe("finance-2");
  });

  it("two-way check: a reservation whose account does not hold the id is 'no such id'", async () => {
    await db.doc(`users/${LEADER}`).update({ loginId: "someone.else@kepc.org" });
    const r = await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }));
    expect(r.challengeId).toHaveLength(20);
    expect(await mailsOfType("initial_login_code")).toHaveLength(0);
  });

  it("concurrent changes to the same new id: exactly one wins", async () => {
    await seedUnregistered("training", "dept", "10.2");
    const results = await Promise.allSettled([
      adminChangeLoginIdDef.handler(adminReq({ accountId: LEADER, newLoginId: "shared@kepc.org", reason: "실제 주소로 변경" })),
      adminChangeLoginIdDef.handler(adminReq({ accountId: "training", newLoginId: "shared@kepc.org", reason: "실제 주소로 변경" })),
    ]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const holder = (await loginIdRef("shared@kepc.org").get()).get("accountId");
    expect((await user(holder)).loginId).toBe("shared@kepc.org");
  });
});

describe("initial login with login mail code (9.2)", () => {
  it("sends a 6-digit code only to the login id address; same answer shape and >=300ms whatever happens", async () => {
    const t0 = Date.now();
    const r = await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER).toUpperCase(), password: LEADER.toUpperCase() }));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(INITIAL_LOGIN_MIN_MS - 5);
    const [mail] = await codeMails(r.challengeId);
    expect(mail.to).toEqual([{ kind: "address", email: L(LEADER) }]);
    expect(mail.data.code).toMatch(/^\d{6}$/);
    expect((await user(LEADER)).currentInitialChallengeId).toBe(r.challengeId);
    const ch = (await db.doc(`initialLoginChallenges/${r.challengeId}`).get()).data()!;
    expect(ch).toMatchObject({ accountId: LEADER, holderRound: 1, loginIdVersion: 1, registrationGrantNo: 1, status: "pending", attempts: 0 });
    expect(JSON.stringify(ch)).not.toContain(mail.data.code);

    const shape = (x: any) => [Object.keys(x).sort().join(","), x.challengeId.length, x.message];
    for (const [loginId, password] of [
      ["nobody@kepc.org", "nobody"],
      [L(LEADER), "wrong-password"],
      [L(CHAIR), CHAIR], // active account
      [LEADER, LEADER], // bare account code
    ]) {
      const t = Date.now();
      const x = await initialLoginDef.handler(noAuthReq({ loginId, password }, "198.51.100.77"));
      expect(Date.now() - t).toBeGreaterThanOrEqual(INITIAL_LOGIN_MIN_MS - 5);
      expect(shape(x)).toEqual(shape(r));
    }
    expect(await mailsOfType("initial_login_code")).toHaveLength(1);
    // A fake challenge id is never stored and fails like any wrong code, with the same timing floor as a real one.
    const tv = Date.now();
    await expectReason(verifyInitialLoginDef.handler(noAuthReq({ challengeId: "A".repeat(20), code: "123456" })), "initial_code_invalid");
    expect(Date.now() - tv).toBeGreaterThanOrEqual(VERIFY_INITIAL_MIN_MS - 5);
    const tr = Date.now();
    await expectReason(verifyInitialLoginDef.handler(noAuthReq({ challengeId: r.challengeId, code: "12345" })), "initial_code_invalid");
    expect(Date.now() - tr).toBeGreaterThanOrEqual(VERIFY_INITIAL_MIN_MS - 5);
  });

  it("wrong code counts attempts and initial-login failures; 5 attempts lock; expiry; resend voids the old challenge", async () => {
    const r = await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }));
    const code = (await codeMails(r.challengeId))[0].data.code as string;
    const wrong = code === "000000" ? "111111" : "000000";
    await expectReason(verifyInitialLoginDef.handler(noAuthReq({ challengeId: r.challengeId, code: wrong })), "initial_code_invalid");
    expect((await db.doc(`initialLoginChallenges/${r.challengeId}`).get()).get("attempts")).toBe(1);
    expect((await user(LEADER)).initialLoginFailures).toBe(1);

    // Resend: a new challenge, the previous one is void (its code no longer works).
    const r2 = await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }));
    expect((await db.doc(`initialLoginChallenges/${r.challengeId}`).get()).get("status")).toBe("void");
    await expectReason(verifyInitialLoginDef.handler(noAuthReq({ challengeId: r.challengeId, code })), "initial_code_invalid");
    const code2 = (await codeMails(r2.challengeId))[0].data.code as string;
    const wrong2 = code2 === "000000" ? "111111" : "000000";
    for (let i = 0; i < 3; i++) await expectReason(verifyInitialLoginDef.handler(noAuthReq({ challengeId: r2.challengeId, code: wrong2 })), "initial_code_invalid");
    // 1 + 3 failures so far; one more reaches the account lock (5) before the challenge's own 5 attempts.
    await expectReason(verifyInitialLoginDef.handler(noAuthReq({ challengeId: r2.challengeId, code: wrong2 })), "initial_code_invalid");
    expect((await user(LEADER)).initialLoginFailures).toBe(5);
    await expectReason(verifyInitialLoginDef.handler(noAuthReq({ challengeId: r2.challengeId, code: code2 })), "initial_code_invalid");

    // Expiry (fresh account).
    await seedUnregistered("training", "dept", "10.2");
    const r3 = await initialLoginDef.handler(noAuthReq({ loginId: L("training"), password: "training" }));
    const code3 = (await codeMails(r3.challengeId))[0].data.code;
    await db.doc(`initialLoginChallenges/${r3.challengeId}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await expectReason(verifyInitialLoginDef.handler(noAuthReq({ challengeId: r3.challengeId, code: code3 })), "initial_code_invalid");
  });

  it("per-account code limit: 5 sends an hour (IP and global limits first)", async () => {
    for (let i = 0; i < 5; i++) await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }, `10.9.0.${i}`));
    await expectReason(initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }, "10.9.1.1")), "rate_limited");
    await clearLimits();
    for (let i = 0; i < 10; i++) await initialLoginDef.handler(noAuthReq({ loginId: `ghost${i}@kepc.org`, password: "x" }, "10.9.2.2"));
    await expectReason(initialLoginDef.handler(noAuthReq({ loginId: "ghost-x@kepc.org", password: "x" }, "10.9.2.2")), "rate_limited");
  });

  it("correct code: token + verified login mail; the same code again returns the SAME token (lost response)", async () => {
    const v = await initialLoginWithCode(L(LEADER), LEADER);
    expect(v.loginEmail).toBe(L(LEADER));
    const ch = (await db.doc(`initialLoginChallenges/${v.challengeId}`).get()).data()!;
    expect(ch.status).toBe("used");
    const again = await verifyInitialLoginDef.handler(noAuthReq({ challengeId: v.challengeId, code: v.code }));
    expect(again.token).toBe(v.token);
    expect((await db.doc(`initialLoginChallenges/${v.challengeId}`).get()).get("attempts")).toBe(0);
    const wrong = v.code === "000000" ? "111111" : "000000";
    await expectReason(verifyInitialLoginDef.handler(noAuthReq({ challengeId: v.challengeId, code: wrong })), "initial_code_invalid");

    // The registration form carries the login mail from the SERVER record; personal addresses add up to 5 in total.
    await expectReason(
      submitRegistrationDef.handler(anonReq({ token: v.token, name: "홍", phone: "4085551234", emails: ["a@x.co", "b@x.co", "c@x.co", "d@x.co", "e@x.co"] })),
      "email_limit",
    );
    const sub = await submitRegistrationDef.handler(anonReq({ token: v.token, name: "홍길동", phone: "4085551234", emails: [] }));
    const req = (await db.doc(`registrationRequests/${sub.requestId}`).get()).data()!;
    expect(req.applicant).toMatchObject({ emails: [L(LEADER)], loginEmail: L(LEADER) });
    expect(req).toMatchObject({ initialChallengeId: v.challengeId, loginIdVersion: 1 });
    expect((await user(LEADER)).currentRegistrationRequestId).toBe(sub.requestId);
  });

  it("rejection voids the challenge; reissue (9.3) bumps the grant, voids the challenge and the handover", async () => {
    const a = await applyWithLoginMail(LEADER);
    await decideRegistrationDef.handler(staffReq({ requestId: a.requestId, decision: "reject", reason: "선출된 분이 아닙니다" }, chairUid));
    expect((await db.doc(`initialLoginChallenges/${a.challengeId}`).get()).get("status")).toBe("void");
    expect((await user(LEADER)).currentInitialChallengeId).toBeNull();

    const r = await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }));
    await db.doc(`users/${LEADER}`).update({ mailboxHandover: { holderRound: 1, loginIdVersion: 1, registrationGrantNo: 1, loginId: L(LEADER), kind: "org_mailbox" } });
    await adminReissueRegistrationDef.handler(adminReq({ accountId: LEADER }));
    const u = await user(LEADER);
    expect(u).toMatchObject({ registrationGrantNo: 2, mailboxHandover: null, currentInitialChallengeId: null });
    expect((await db.doc(`initialLoginChallenges/${r.challengeId}`).get()).get("status")).toBe("void");
  });
});

describe("registration policy and mailbox handover (9.2 운영 차단)", () => {
  it("missing or unknown policy stops registration at issue, verify and submit (same answers)", async () => {
    const v = await initialLoginWithCode(L(LEADER), LEADER);
    for (const mode of [null, "open"]) {
      await setPolicy(mode);
      await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }, "10.1.1.1"));
      await expectReason(submitRegistrationDef.handler(anonReq({ token: v.token, name: "홍", phone: "4085551234" })), "register_token_invalid");
    }
    expect(await mailsOfType("initial_login_code")).toHaveLength(1);
    // verify: a challenge issued while open cannot be verified once the policy is gone.
    await setPolicy("dev_open");
    await clearLimits();
    const r = await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }));
    const code = (await codeMails(r.challengeId))[0].data.code;
    await setPolicy(null);
    await expectReason(verifyInitialLoginDef.handler(noAuthReq({ challengeId: r.challengeId, code })), "initial_code_invalid");
  });

  it("enforce: temporary ids and missing handovers get no code; handover is bound to round, version, grant and id", async () => {
    await setPolicy("enforce");
    await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }));
    expect(await mailsOfType("initial_login_code")).toHaveLength(0);
    // Handover on a temporary id is refused.
    await expectReason(adminConfirmMailboxHandoverDef.handler(adminReq({ accountId: LEADER, loginId: L(LEADER), loginIdVersion: 1, kind: "org_mailbox" })), "login_id_temporary");

    await adminChangeLoginIdDef.handler(adminReq({ accountId: LEADER, newLoginId: REAL, reason: "실제 직책 메일" }));
    expect(await user(LEADER)).toMatchObject({ loginId: REAL, loginIdVersion: 2, loginIdKind: "assigned" });
    await initialLoginDef.handler(noAuthReq({ loginId: REAL, password: LEADER }));
    expect(await mailsOfType("initial_login_code")).toHaveLength(0); // no handover yet

    // The admin confirms what was shown; a stale version is refused.
    await expectReason(adminConfirmMailboxHandoverDef.handler(adminReq({ accountId: LEADER, loginId: REAL, loginIdVersion: 1, kind: "org_mailbox" })), "login_id_changed");
    await expectReason(
      adminConfirmMailboxHandoverDef.handler(adminReq({ accountId: LEADER, loginId: REAL, loginIdVersion: 2, kind: "org_mailbox" }, { authTimeSec: Math.floor(Date.now() / 1000) - 600 })),
      "reauth_required",
    );
    await adminConfirmMailboxHandoverDef.handler(adminReq({ accountId: LEADER, loginId: REAL, loginIdVersion: 2, kind: "org_mailbox" }));
    expect((await user(LEADER)).mailboxHandover).toMatchObject({ holderRound: 1, loginIdVersion: 2, registrationGrantNo: 1, loginId: REAL, kind: "org_mailbox" });
    await clearLimits();
    const v = await initialLoginWithCode(REAL, LEADER);
    expect(v.loginEmail).toBe(REAL);

    // A token already issued is refused once the handover is gone (same-round id change clears it).
    await adminChangeLoginIdDef.handler(adminReq({ accountId: LEADER, newLoginId: "other.box@kepc.org", reason: "주소 정정" }));
    expect((await user(LEADER)).mailboxHandover).toBeNull();
    await expectReason(submitRegistrationDef.handler(anonReq({ token: v.token, name: "홍", phone: "4085551234" })), "register_token_invalid");
  });

  it("enforce: a reissue in the same round needs a new handover; send-time check applies the same policy", async () => {
    await adminChangeLoginIdDef.handler(adminReq({ accountId: LEADER, newLoginId: REAL, reason: "실제 직책 메일" }));
    await adminConfirmMailboxHandoverDef.handler(adminReq({ accountId: LEADER, loginId: REAL, loginIdVersion: 2, kind: "personal" }));
    await setPolicy("enforce");
    const r = await initialLoginDef.handler(noAuthReq({ loginId: REAL, password: LEADER }));
    const [mail] = await codeMails(r.challengeId);
    expect(await securityCodeCancelReason("initial_login_code", mail.data, REAL)).toBeNull();
    expect(await securityCodeCancelReason("initial_login_code", mail.data, "someone@else.org")).toBe("address_changed");
    await db.doc(`users/${LEADER}`).update({ mailboxHandover: null });
    expect(await securityCodeCancelReason("initial_login_code", mail.data, REAL)).toBe("registration_blocked");
    await adminConfirmMailboxHandoverDef.handler(adminReq({ accountId: LEADER, loginId: REAL, loginIdVersion: 2, kind: "personal" }));
    await adminReissueRegistrationDef.handler(adminReq({ accountId: LEADER }));
    expect((await user(LEADER)).mailboxHandover).toBeNull();
    expect(await securityCodeCancelReason("initial_login_code", mail.data, REAL)).toBe("request_void");
  });
});

describe("security code mails (7.1)", () => {
  it("both new code types are scrubbed code types; send-time recheck voids old, expired and scrubbed requests", async () => {
    expect(CODE_TYPES.has("initial_login_code")).toBe(true);
    expect(CODE_TYPES.has("login_email_recheck_code")).toBe(true);
    const r = await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }));
    const [mail] = await codeMails(r.challengeId);
    expect(await securityCodeCancelReason("initial_login_code", { ...mail.data, code: undefined }, L(LEADER))).toBe("code_scrubbed");
    await db.doc(`initialLoginChallenges/${r.challengeId}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) });
    expect(await securityCodeCancelReason("initial_login_code", mail.data, L(LEADER))).toBe("request_expired");
    await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }));
    expect(await securityCodeCancelReason("initial_login_code", mail.data, L(LEADER))).toBe("request_void");
  });
});

describe("reset (9.4) and login id change (9.13)", () => {
  it("reset voids the login mail proofs and the handover; the new holder verifies again", async () => {
    const leadUid = await seedActiveAccount("lead-x", "dept", "10.2", { createAuthUser: true });
    await reserveLoginId("lead-x", REAL, { mailboxHandover: { holderRound: 1, loginIdVersion: 1, registrationGrantNo: 1, loginId: REAL, kind: "org_mailbox" } });
    await db.collection("users/lead-x/notifyEmails").add({ email: REAL, status: "verified", loginMail: true });
    await adminResetAccountDef.handler(adminReq({ accountId: "lead-x", reason: "담당자 교체" }));
    const u = await user("lead-x");
    expect(u).toMatchObject({ status: "unregistered", holderRound: 2, registrationGrantNo: 2, mailboxHandover: null, loginId: REAL });
    expect((await db.collection("users/lead-x/notifyEmails").get()).size).toBe(0);
    void leadUid;
    const v = await initialLoginWithCode(REAL, "lead-x");
    expect(v.loginEmail).toBe(REAL);
  });

  it("unregistered account: old id becomes unknown at once, new id gets the code; audit keeps the account code", async () => {
    const r0 = await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }));
    await expectReason(adminChangeLoginIdDef.handler(adminReq({ accountId: LEADER, newLoginId: "not an address", reason: "실제 주소로" })), "invalid_login_id");
    await expectReason(adminChangeLoginIdDef.handler(adminReq({ accountId: LEADER, newLoginId: L(CHAIR), reason: "실제 주소로" })), "login_id_taken");
    const res = await adminChangeLoginIdDef.handler(adminReq({ accountId: LEADER, newLoginId: REAL.toUpperCase(), reason: "실제 주소로" }));
    expect(res).toMatchObject({ result: "changed", loginId: REAL, loginIdVersion: 2 });
    expect((await loginIdRef(L(LEADER)).get()).exists).toBe(false);
    expect((await db.doc(`initialLoginChallenges/${r0.challengeId}`).get()).get("status")).toBe("void");
    await initialLoginDef.handler(noAuthReq({ loginId: L(LEADER), password: LEADER }));
    expect(await mailsOfType("initial_login_code")).toHaveLength(1);
    const v = await initialLoginWithCode(REAL, LEADER);
    expect((await codeMails(v.challengeId))[0].to).toEqual([{ kind: "address", email: REAL }]);
    const audit = await db.collection("auditLogs").where("action", "==", "account.login_id_change").get();
    expect(audit.docs[0].data()).toMatchObject({ target: `users/${LEADER}`, actor: { accountId: "admin" }, details: { from: L(LEADER), to: REAL } });
    // Same request again: unchanged.
    expect(await adminChangeLoginIdDef.handler(adminReq({ accountId: LEADER, newLoginId: REAL, reason: "실제 주소로" }))).toMatchObject({ result: "unchanged" });
  });

  it("pending or approved-but-unused normal registration is cancelled; its link dies; applicant and approver are told", async () => {
    const a = await applyWithLoginMail(LEADER, L(LEADER), ["hong@example.com"]);
    await decideRegistrationDef.handler(staffReq({ requestId: a.requestId, decision: "approve", method: "대면", deliveryEmail: L(LEADER) }, chairUid));
    const token = signLink((await lastMail("registration_approved")).data.link);
    await adminChangeLoginIdDef.handler(adminReq({ accountId: LEADER, newLoginId: REAL, reason: "실제 주소로" }));
    const u = await user(LEADER);
    expect(u).toMatchObject({ status: "unregistered", registrationRequestNo: 2, holderName: null });
    expect((await db.doc(`registrationRequests/${a.requestId}`).get()).get("status")).toBe("superseded");
    await expectReason(completeRegistrationDef.handler(noAuthReq({ requestId: rid(), token, newPassword: "correct horse battery" })), "link_invalid");
    const cancelled = await mailsOfType("registration_cancelled");
    expect(cancelled.map((m) => m.to[0]).sort((x: any, y: any) => x.kind.localeCompare(y.kind))).toEqual([
      { kind: "account", accountId: CHAIR, holderRound: 1 },
      { kind: "address", email: "hong@example.com" },
    ]);
  });

  it("refused while resetting, during an open credential op, an operator link or a reactivation", async () => {
    const change = (id: string) => adminChangeLoginIdDef.handler(adminReq({ accountId: id, newLoginId: `${id}.x@kepc.org`, reason: "실제 주소로" }));
    await db.doc(`users/${LEADER}`).update({ status: "resetting" });
    await expectReason(change(LEADER), "account_resetting");
    await db.doc(`users/${LEADER}`).update({ status: "unregistered", credentialControl: { epoch: 0, opId: "op-1" } });
    await db.doc("credentialOps/op-1").set({ status: "open", expiresAt: Timestamp.fromMillis(Date.now() + 3600_000) });
    await expectReason(change(LEADER), "credential_op_in_progress");
    await db.doc("credentialOps/op-1").update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await change(LEADER); // an expired op no longer blocks

    await seedUnregistered("admin-2", "admin", null, { status: "pending_approval", operatorRecoveryId: "rec-1" });
    await db.doc("operatorRecoveries/rec-1").set({ used: false, superseded: false, expiresAt: Timestamp.fromMillis(Date.now() + 3600_000) });
    await expectReason(change("admin-2"), "operator_link_active");

    await seedUnregistered("finance", "finance", null, { status: "pending_approval" });
    await db.collection("registrationRequests").add({ kind: "registration", source: "reactivation", accountId: "finance", status: "pending", requestNo: 1 });
    await expectReason(change("finance"), "reactivation_in_progress");
  });

  it("active account: login mail entry removed, reset link to it dies, new mail unverified until the holder confirms", async () => {
    const uid = await seedActiveAccount("lead-a", "dept", "10.2");
    await reserveLoginId("lead-a");
    const lm = await db.collection("users/lead-a/notifyEmails").add({ email: L("lead-a"), status: "verified", loginMail: true, verifyCodeHash: null, verifyExpiresAt: null });
    await addVerifiedNotifyEmail("lead-a", "kim@example.com");
    const sent = await adminSendPasswordResetLinkDef.handler(adminReq({ accountId: "lead-a", method: "대면", emailId: lm.id }));
    expect((await getMyAccountDef.handler(staffReq({}, uid)))).toMatchObject({ loginId: L("lead-a"), loginMailVerified: true, loginMailPrompt: false });

    await adminChangeLoginIdDef.handler(adminReq({ accountId: "lead-a", newLoginId: "lead.a@kepc.org", reason: "실제 주소로" }));
    const emails = (await listMyNotifyEmailsDef.handler(staffReq({}, uid))).emails;
    expect(emails.map((e: any) => e.email)).toEqual(["kim@example.com"]);
    expect((await db.doc(`registrationRequests/${sent.requestId}`).get()).get("status")).toBe("superseded");
    // Session and login are untouched; next login shows the prompt.
    expect(await user("lead-a")).toMatchObject({ authUid: uid, status: "active", loginIdVersion: 2 });
    expect(await getMyAccountDef.handler(staffReq({}, uid))).toMatchObject({ loginId: "lead.a@kepc.org", loginMailVerified: false, loginMailPrompt: true });
    // Login works only with the new id.
    expect((await getLoginEmailDef.handler(noAuthReq({ loginId: "lead.a@kepc.org" }))).email).toBe(`${uid}@accounts.invalid`);
    expect((await getLoginEmailDef.handler(noAuthReq({ loginId: L("lead-a") }))).email).not.toBe(`${uid}@accounts.invalid`);
  });

  it("bulk: per-row results, swap refused, re-run unchanged, handover column recorded on the NEW version", async () => {
    await seedUnregistered("training", "dept", "10.2");
    await seedUnregistered("finance", "finance", null);
    await reserveLoginId("finance", "fin@kepc.org");
    await reserveLoginId("training", "train@kepc.org");
    const rows = [
      { accountId: LEADER, newLoginId: REAL, handover: "org_mailbox" as const },
      { accountId: "training", newLoginId: "fin@kepc.org" },
      { accountId: "finance", newLoginId: "train@kepc.org" },
      { accountId: "Bad Id", newLoginId: "x@kepc.org" },
      { accountId: CHAIR, newLoginId: "nope" },
    ];
    const r1 = (await adminBulkChangeLoginIdsDef.handler(adminReq({ rows, reason: "운영 전환 일괄 변경" }))).results;
    expect(r1.map((x: any) => [x.accountId, x.result, x.reason ?? x.handover ?? null])).toEqual([
      [LEADER, "changed", "confirmed"],
      ["training", "error", "login_id_swap"],
      ["finance", "error", "login_id_swap"],
      ["Bad Id", "error", "invalid_account_id"],
      [CHAIR, "error", "invalid_login_id"],
    ]);
    expect((await user(LEADER)).mailboxHandover).toMatchObject({ loginIdVersion: 2, loginId: REAL });
    const r2 = (await adminBulkChangeLoginIdsDef.handler(adminReq({ rows: rows.slice(0, 1), reason: "운영 전환 일괄 변경" }))).results;
    expect(r2[0]).toMatchObject({ result: "unchanged", handover: "already" });
  });
});

describe("active account login mail check (9.13)", () => {
  async function activeWithNewId() {
    const uid = await seedActiveAccount("lead-a", "dept", "10.2");
    await reserveLoginId("lead-a", "lead.a@kepc.org", { loginIdVersion: 2 });
    return uid;
  }

  it("recent re-auth; code to the login id; verify adds a 'login mail' entry in the same transaction", async () => {
    const uid = await activeWithNewId();
    await expectReason(startLoginEmailCheckDef.handler(staffReq({}, uid, { authTimeSec: Math.floor(Date.now() / 1000) - 600 })), "reauth_required");
    const s1 = await startLoginEmailCheckDef.handler(staffReq({}, uid));
    const s2 = await startLoginEmailCheckDef.handler(staffReq({}, uid)); // resend voids the first
    expect((await db.doc(`loginEmailChecks/${s1.checkId}`).get()).get("status")).toBe("void");
    const mail = (await mailsOfType("login_email_recheck_code")).find((m) => m.data.checkId === s2.checkId)!;
    expect(mail.to).toEqual([{ kind: "address", email: "lead.a@kepc.org" }]);
    expect(await securityCodeCancelReason("login_email_recheck_code", mail.data, "lead.a@kepc.org")).toBeNull();
    const old = (await mailsOfType("login_email_recheck_code")).find((m) => m.data.checkId === s1.checkId)!;
    expect(await securityCodeCancelReason("login_email_recheck_code", old.data, "lead.a@kepc.org")).toBe("request_void");
    const wrong = mail.data.code === "000000" ? "111111" : "000000";
    await expectReason(verifyLoginEmailCheckDef.handler(staffReq({ checkId: s2.checkId, code: wrong }, uid)), "code_invalid");
    await verifyLoginEmailCheckDef.handler(staffReq({ checkId: s2.checkId, code: mail.data.code }, uid));
    const emails = (await listMyNotifyEmailsDef.handler(staffReq({}, uid))).emails;
    expect(emails).toEqual([expect.objectContaining({ email: "lead.a@kepc.org", status: "verified", loginMail: true })]);
    expect(await getMyAccountDef.handler(staffReq({}, uid))).toMatchObject({ loginMailVerified: true, loginMailPrompt: false });
    await expectReason(startLoginEmailCheckDef.handler(staffReq({}, uid)), "login_mail_already_verified");

    // Removing it from notifications: not re-added automatically, no more prompt.
    await removeNotifyEmailDef.handler(staffReq({ emailId: emails[0].emailId }, uid));
    expect(await getMyAccountDef.handler(staffReq({}, uid))).toMatchObject({ loginMailVerified: false, loginMailPrompt: false });
    expect((await db.collection("users/lead-a/notifyEmails").get()).size).toBe(0);
  });

  it("5-address limit; an existing personal entry for the same address only gets the mark; 5 tries; expiry; login change", async () => {
    const uid = await activeWithNewId();
    for (let i = 0; i < 5; i++) await addVerifiedNotifyEmail("lead-a", `p${i}@example.com`);
    await expectReason(startLoginEmailCheckDef.handler(staffReq({}, uid)), "email_limit");
    const all = await db.collection("users/lead-a/notifyEmails").get();
    await all.docs[0].ref.update({ email: "lead.a@kepc.org" });
    const s = await startLoginEmailCheckDef.handler(staffReq({}, uid));
    const code = (await lastMail("login_email_recheck_code")).data.code;
    await verifyLoginEmailCheckDef.handler(staffReq({ checkId: s.checkId, code }, uid));
    const after = await db.collection("users/lead-a/notifyEmails").get();
    expect(after.size).toBe(5);
    expect(after.docs.filter((d) => d.get("loginMail") === true).map((d) => d.get("email"))).toEqual(["lead.a@kepc.org"]);

    // Tries and expiry on a fresh account.
    const uid2 = await seedActiveAccount("lead-b", "dept", "10.1");
    await reserveLoginId("lead-b", "lead.b@kepc.org");
    const s2 = await startLoginEmailCheckDef.handler(staffReq({}, uid2));
    const c2 = (await lastMail("login_email_recheck_code")).data.code;
    const wrong = c2 === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) await expectReason(verifyLoginEmailCheckDef.handler(staffReq({ checkId: s2.checkId, code: wrong }, uid2)), "code_invalid");
    await expectReason(verifyLoginEmailCheckDef.handler(staffReq({ checkId: s2.checkId, code: c2 }, uid2)), "code_locked");
    await clearLimits();
    const s3 = await startLoginEmailCheckDef.handler(staffReq({}, uid2));
    const c3 = (await lastMail("login_email_recheck_code")).data.code;
    await db.doc(`loginEmailChecks/${s3.checkId}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) });
    await expectReason(verifyLoginEmailCheckDef.handler(staffReq({ checkId: s3.checkId, code: c3 }, uid2)), "code_expired");
    // A check started by an earlier login cannot be finished by another login of the account.
    const s4 = await startLoginEmailCheckDef.handler(staffReq({}, uid2));
    const c4 = (await lastMail("login_email_recheck_code")).data.code;
    await db.doc("users/lead-b").update({ authUid: "uid-new" });
    await db.doc("authAccounts/uid-new").set({ accountId: "lead-b", accountType: "dept", scopeCode: "10.1", status: "active" });
    await expectReason(verifyLoginEmailCheckDef.handler(staffReq({ checkId: s4.checkId, code: c4 }, "uid-new")), "check_invalid");
  });

  it("admins need TOTP; nobody can confirm another account's login mail", async () => {
    await expectReason(startLoginEmailCheckDef.handler(staffReq({}, adminUid)), "totp_required");
    const s = await startLoginEmailCheckDef.handler(adminReq({}));
    expect(s.email).toBe(L("admin"));
    const uid = await activeWithNewId();
    // lead-a cannot use the admin's check id.
    const code = (await lastMail("login_email_recheck_code")).data.code;
    await expectReason(verifyLoginEmailCheckDef.handler(staffReq({ checkId: s.checkId, code }, uid)), "check_invalid");
  });
});

describe("operator scripts and dev migration (9.13)", () => {
  it("bootstrap reserves the default admin id in one transaction; recover keeps a changed id and restores its reservation", async () => {
    await resetEmulators();
    const b = await bootstrapAdmin({ operator: "op@kepc.org", baseUrl: "http://x" });
    expect(b.loginId).toBe(L("admin"));
    expect((await loginIdRef(L("admin")).get()).get("accountId")).toBe("admin");
    await loginIdRef(L("admin")).delete();
    const b2 = await bootstrapAdmin({ operator: "op@kepc.org", baseUrl: "http://x" });
    expect(b2.loginId).toBe(L("admin"));
    expect((await loginIdRef(L("admin")).get()).exists).toBe(true);

    await db.doc("users/admin").update({ status: "active", operatorRecoveryId: null, loginId: "boss@kepc.org", loginIdVersion: 3 });
    await loginIdRef(L("admin")).delete();
    const r = await recoverAdmin({ operator: "op@kepc.org", baseUrl: "http://x", accountId: "admin", reason: "TOTP 기기 분실" });
    expect(r.loginId).toBe("boss@kepc.org");
    expect(await user("admin")).toMatchObject({ loginId: "boss@kepc.org", loginIdVersion: 3, status: "pending_approval" });
    expect((await loginIdRef("boss@kepc.org").get()).get("accountId")).toBe("admin");

    await db.doc("users/thief").set({ accountId: "thief", loginId: "boss2@kepc.org" });
    await loginIdRef("boss2@kepc.org").set({ accountId: "thief", loginId: "boss2@kepc.org" });
    await db.doc("users/admin").update({ loginId: "boss2@kepc.org" });
    await expect(recoverAdmin({ operator: "op@kepc.org", baseUrl: "http://x", accountId: "admin", reason: "TOTP 기기 분실" })).rejects.toThrow(/already used/);
  });

  it("migration fills missing ids, restores reservations, reports conflicts, never overwrites, is idempotent", async () => {
    await resetEmulators();
    await db.doc("users/old-a").set({ accountId: "old-a", status: "unregistered" });
    await db.doc("users/old-b").set({ accountId: "old-b", status: "active", loginId: "b.real@kepc.org", loginIdVersion: 4, loginIdKind: "assigned", registrationGrantNo: 2 });
    await db.doc("users/old-c").set({ accountId: "old-c", status: "unregistered" });
    await db.doc("users/x").set({ accountId: "x", loginId: L("old-c"), loginIdVersion: 1, loginIdKind: "temporary", registrationGrantNo: 1 });
    await loginIdRef(L("old-c")).set({ accountId: "x", loginId: L("old-c") });
    const r = await migrateLoginIds();
    expect(r.filled).toEqual(["old-a"]);
    expect(r.restored).toEqual(["old-b"]);
    expect(r.conflicts).toEqual([{ accountId: "old-c", loginId: L("old-c"), heldBy: "x" }]);
    expect(await user("old-a")).toMatchObject({ loginId: L("old-a"), loginIdVersion: 1, loginIdKind: "temporary", registrationGrantNo: 1 });
    expect(await user("old-b")).toMatchObject({ loginId: "b.real@kepc.org", loginIdVersion: 4 });
    expect((await loginIdRef("b.real@kepc.org").get()).get("accountId")).toBe("old-b");
    const again = await migrateLoginIds();
    expect(again.filled).toEqual([]);
    expect(again.restored).toEqual([]);
    expect(again.conflicts).toHaveLength(1);
    expect(again.unchanged.sort()).toEqual(["old-a", "old-b", "x"]);
  });
});
