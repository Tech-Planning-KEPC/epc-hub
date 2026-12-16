// 9.14.4 new registration (login stage, personal email code, submit, two-address approval, completion), 9.14.7 personal
// email login, 9.14.9 one personal email per account + release requests, 9.14.10 B (approval generation, deadlines).
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/mail/contract", () => ({ reexpandNoRecipientEvents: vi.fn(async () => undefined) }));

import { db, Timestamp } from "../../src/lib/firebase";
import { requireStaff } from "../../src/lib/session";
import { getLoginEmailDef, getLoginStageDef, getMyAccountDef, LOGIN_STAGE_MIN_MS } from "../../src/accounts/login";
import {
  decideRegistrationDef,
  expireStaleRegistrations,
  listRegistrationRequestsDef,
  registrationLinkCancelReason,
  sendRegistrationEmailCodeDef,
  submitRegistrationDef,
  verifyRegistrationEmailCodeDef,
} from "../../src/accounts/registration";
import { decideReleaseRequestDef, listReleaseRequestsDef, requestAccountReleaseDef } from "../../src/accounts/releaseRequests";
import { completeRegistrationDef } from "../../src/accounts/credentialFns";
import { loginIdKey } from "../../src/accounts/loginIds";
import { migrateRegistration119 } from "../../src/accounts/registrationMigration";
import { normalizeUsPhone } from "../../src/shared/phone";
import { expIn, signToken } from "../../src/lib/links";
import { anonToken, fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import {
  anonReq,
  applyForRegistration,
  authAccount,
  expectReason,
  L,
  lastCodeTo,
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
  verifyRegistrationEmail,
} from "./util";

const LEADER = "new-life";
const OTHER = "other-dept";
const CHAIR = "evangelism-chair";
const PERSONAL = "hong@example.com";

let chairUid: string;
let adminUid: string;

const chair = <T>(data: T, opts: Parameters<typeof staffToken>[1] = {}) => staffReq(data, chairUid, opts);
const admin = <T>(data: T) => staffReq(data, adminUid, { totp: true });
const approve = (requestId: string, extra: Record<string, unknown> = {}) =>
  decideRegistrationDef.handler(chair({ requestId, decision: "approve", method: "church_phone", personalEmailChecked: true, ...extra }));
const linksOf = async (requestId: string) =>
  (await mailsOfType("registration_approved")).filter((m) => m.data.link.payload.q === requestId);
const complete = (token: string, pw = "correct horse battery") => completeRegistrationDef.handler(noAuthReq({ requestId: rid(), token, newPassword: pw }));

/** Register `accountId` fully (apply, approve, complete with the personal link). Returns the new auth uid. */
async function registerFully(accountId: string, email: string) {
  const { requestId } = await applyForRegistration(accountId, { email });
  await approve(requestId);
  const links = await linksOf(requestId);
  const p = links.find((m) => m.to[0].email === email)!;
  await complete(signLink(p.data.link));
  return (await user(accountId)).authUid as string;
}

beforeEach(async () => {
  await resetEmulators();
  await seedOrg({ code: "10", chairId: CHAIR }, [
    { code: "10.1", leaderId: LEADER, name: "새생명부" },
    { code: "10.2", leaderId: "training" },
    { code: "10.3", leaderId: OTHER },
  ]);
  chairUid = await seedActiveAccount(CHAIR, "chair", "10");
  await reserveLoginId(CHAIR);
  adminUid = await seedActiveAccount("admin", "admin", null);
  await reserveLoginId("admin");
  await db.doc("settings/admins").set({ active: ["admin"] });
  await seedActiveAccount("training", "dept", "10.2");
  await reserveLoginId("training");
  await seedUnregistered(LEADER, "dept", "10.1");
  await seedUnregistered(OTHER, "dept", "10.3");
  await setPolicy("dev_open");
});

describe("phone format", () => {
  it("US numbers normalize to +1; others are refused", () => {
    expect(normalizeUsPhone("(408) 555-1234")).toBe("+14085551234");
    expect(normalizeUsPhone("+1 408.555.1234")).toBe("+14085551234");
    expect(normalizeUsPhone("14085551234")).toBe("+14085551234");
    for (const bad of ["555-1234", "+82 10 1234 5678", "0085551234", "408555123x"]) expect(normalizeUsPhone(bad)).toBeNull();
  });
});

describe("login stage (9.14.4 1), 9.14.7)", () => {
  it("unregistered -> register, pending -> pending, active/unknown -> password (fake address like getLoginEmail), >=300ms", async () => {
    const t0 = Date.now();
    expect(await getLoginStageDef.handler(noAuthReq({ loginId: L(LEADER).toUpperCase() }))).toEqual({ stage: "register", loginId: L(LEADER) });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(LOGIN_STAGE_MIN_MS - 5);
    const ghost = await getLoginStageDef.handler(noAuthReq({ loginId: "nobody@kepc.org" }));
    const ghostEmail = await getLoginEmailDef.handler(noAuthReq({ loginId: "nobody@kepc.org" }));
    expect(ghost).toEqual({ stage: "password", email: ghostEmail.email, rememberEnabled: false });
    expect(await getLoginStageDef.handler(noAuthReq({ loginId: L("training") }))).toEqual({ stage: "password", email: "uid-training@accounts.invalid", rememberEnabled: false });
    await applyForRegistration(LEADER, { email: PERSONAL });
    expect(await getLoginStageDef.handler(noAuthReq({ loginId: L(LEADER) }))).toEqual({ stage: "pending" });
    // A pending personal email is not a login address (fake answer), and never opens registration.
    const viaAlias = await getLoginStageDef.handler(noAuthReq({ loginId: PERSONAL }));
    expect(viaAlias.stage).toBe("password");
    expect((viaAlias as { email: string }).email).not.toMatch(/^uid-/);
  });

  it("per-account limit counts the login id and the personal email together", async () => {
    const uid = await registerFully(LEADER, PERSONAL);
    await Promise.all((await db.collection("rateLimits").get()).docs.map((d) => d.ref.delete()));
    for (let i = 0; i < 10; i++) await getLoginEmailDef.handler(noAuthReq({ loginId: L(LEADER) }, `10.0.0.${i}`));
    for (let i = 0; i < 10; i++) {
      const r = await getLoginEmailDef.handler(noAuthReq({ loginId: PERSONAL }, `10.0.1.${i}`));
      expect(r.email).toBe(`${uid}@accounts.invalid`);
    }
    await expectReason(getLoginEmailDef.handler(noAuthReq({ loginId: PERSONAL }, "10.0.2.1")), "rate_limited");
  });
});

describe("registration flow (9.14.4)", () => {
  it("code -> submit -> two-address approval -> one link wins; personal email becomes the login alias", async () => {
    await db.doc("departments/10.1").update({ redirect: { toDeptCode: "10.2", toId: "training", reason: "미선출 기간" }, redirectVersion: 3 });
    const { requestId } = await applyForRegistration(LEADER, { email: PERSONAL, name: "홍길동", memberNo: "987", phone: "408-555-1234" });
    expect(requestId).toBe(`${LEADER}_1`);
    const u0 = await user(LEADER);
    expect(u0).toMatchObject({ status: "pending_approval", holderMemberNo: "987", holderPhone: "+14085551234" });
    expect(u0.pendingLoginAlias).toMatchObject({ email: PERSONAL, requestId });
    expect((await db.doc(`loginIds/${loginIdKey(PERSONAL)}`).get()).data()).toMatchObject({ kind: "alias", state: "pending", accountId: LEADER });
    // Approver mail and the account-email receipt (applicant name only).
    expect((await lastMail("registration_request")).to).toEqual([{ kind: "account", accountId: CHAIR, holderRound: 1 }]);
    const receipt = await lastMail("registration_received");
    expect(receipt.to).toEqual([{ kind: "address", email: L(LEADER) }]);
    expect(receipt.data).toEqual({ accountId: LEADER, label: `${LEADER} label`, applicantName: "홍길동" });

    // A second application while pending is refused.
    await expectReason(sendRegistrationEmailCodeDef.handler(anonReq({ loginId: L(LEADER), email: "x@example.com" }, "anon-2")), "already_pending");

    // The inbox shows both addresses; approval needs the personal-email check and a method.
    const list = await listRegistrationRequestsDef.handler(chair({}));
    expect(list.requests[0]).toMatchObject({ requestId, isNew: true, accountEmail: L(LEADER), personalEmail: PERSONAL, accountEmailCheck: { ok: true, how: "dev_open" }, canDecide: true });
    await expectReason(approve(requestId, { personalEmailChecked: false }), "personal_email_unchecked");
    await expectReason(approve(requestId, { method: "other" }), "method_note_required");
    await expectReason(approve(requestId, {}).then(() => decideRegistrationDef.handler(chair({ requestId, decision: "approve", method: "x" }))), "request_not_pending");

    const links = await linksOf(requestId);
    expect(links.map((m) => m.to[0].email).sort()).toEqual([L(LEADER), PERSONAL].sort());
    expect(links.every((m) => m.data.link.payload.g === 1)).toBe(true);
    const accountToken = signLink(links.find((m) => m.to[0].email === L(LEADER))!.data.link);
    const personalToken = signLink(links.find((m) => m.to[0].email === PERSONAL)!.data.link);

    const done = await complete(personalToken);
    expect(done.stage).toBe("done");
    const u = await user(LEADER);
    expect(u).toMatchObject({ status: "active", holderName: "홍길동", holderMemberNo: "987", pendingLoginAlias: null });
    expect(u.loginAlias).toMatchObject({ email: PERSONAL, holderRound: 1 });
    expect((await db.doc(`loginIds/${loginIdKey(PERSONAL)}`).get()).data()).toMatchObject({ kind: "alias", state: "active" });
    expect((await authAccount(u.authUid)).status).toBe("active");
    await expect(requireStaff(fakeRequest({}, staffToken(u.authUid)))).resolves.toMatchObject({ accountId: LEADER });
    // Both addresses log in to the same login.
    expect((await getLoginEmailDef.handler(noAuthReq({ loginId: PERSONAL }))).email).toBe(`${u.authUid}@accounts.invalid`);
    expect((await getLoginEmailDef.handler(noAuthReq({ loginId: L(LEADER) }))).email).toBe(`${u.authUid}@accounts.invalid`);
    // The personal email (only) became a verified notify email.
    const emails = await db.collection(`users/${LEADER}/notifyEmails`).get();
    expect(emails.docs.map((d) => [d.get("email"), d.get("status")])).toEqual([[PERSONAL, "verified"]]);
    // "등록이 끝났습니다" to both addresses, redirect auto-released.
    expect((await mailsOfType("registration_done")).map((m) => m.to[0].email).sort()).toEqual([L(LEADER), PERSONAL].sort());
    expect((await db.doc("departments/10.1").get()).get("redirect")).toBeNull();
    // The other link of the same approval is dead.
    await expectReason(complete(accountToken, "another good passphrase"), "link_invalid");
    // getMyAccount works and reports mustChange false.
    expect(await getMyAccountDef.handler(fakeRequest({}, staffToken(u.authUid)))).toMatchObject({ accountId: LEADER, mustChange: false });
  });

  it("same address as the account email: no alias, one link", async () => {
    const { requestId } = await applyForRegistration(LEADER, { email: L(LEADER) });
    expect((await user(LEADER)).pendingLoginAlias ?? null).toBeNull();
    await approve(requestId);
    const links = await linksOf(requestId);
    expect(links).toHaveLength(1);
    await complete(signLink(links[0].data.link));
    expect((await user(LEADER)).loginAlias ?? null).toBeNull();
  });

  it("resend bumps the approval generation (old links die), keeps the reservation and the 7-day deadline", async () => {
    const { requestId } = await applyForRegistration(LEADER, { email: PERSONAL });
    await approve(requestId);
    const first = signLink((await linksOf(requestId))[0].data.link);
    const before = (await db.doc(`registrationRequests/${requestId}`).get()).data()!;
    await decideRegistrationDef.handler(chair({ requestId, decision: "resend" }));
    const r = (await db.doc(`registrationRequests/${requestId}`).get()).data()!;
    expect(r.approvalGen).toBe(2);
    expect(r.approval.completeBy.toMillis()).toBe(before.approval.completeBy.toMillis());
    const old = (await linksOf(requestId)).find((m) => m.data.link.payload.g === 1)!;
    expect(await registrationLinkCancelReason(old.data)).toBe("approval_superseded");
    await expectReason(complete(first), "link_invalid");
    expect((await user(LEADER)).pendingLoginAlias.reservationId).toBe(before.alias.reservationId);
    const fresh = (await linksOf(requestId)).filter((m) => m.data.link.payload.g === 2);
    expect(fresh).toHaveLength(2);
    expect((await complete(signLink(fresh[0].data.link))).stage).toBe("done");
  });

  it("reject and [반려하고 다시 받기]: account back to unregistered, reservation released, both addresses told", async () => {
    const { requestId } = await applyForRegistration(LEADER, { email: PERSONAL });
    await expectReason(decideRegistrationDef.handler(chair({ requestId, decision: "reject", reason: "짧음" })), "reason_required");
    await decideRegistrationDef.handler(chair({ requestId, decision: "reject_reopen", reason: "선출된 담당자가 아닙니다" }));
    const u = await user(LEADER);
    expect(u).toMatchObject({ status: "unregistered", holderName: null, holderMemberNo: null, pendingLoginAlias: null });
    expect((await db.doc(`loginIds/${loginIdKey(PERSONAL)}`).get()).exists).toBe(false);
    expect((await mailsOfType("registration_rejected")).map((m) => m.to[0].email).sort()).toEqual([L(LEADER), PERSONAL].sort());
    // The real holder can apply at once (the account's daily limits started over).
    for (let i = 0; i < 2; i++) await applyForRegistration(LEADER, { email: `real${i}@example.com`, anon: `anon-r${i}` }).then(({ requestId: q }) =>
      decideRegistrationDef.handler(chair({ requestId: q, decision: "reject", reason: "다시 확인이 필요합니다" })),
    );
    const again = await applyForRegistration(LEADER, { email: "real@example.com", anon: "anon-real" });
    expect(again.requestId).toBe(`${LEADER}_7`); // submit and reject each move the request number
  });

  it("deadlines: pending 7 days from submit, completion 7 days from approval; expiry releases the reservation", async () => {
    const a = await applyForRegistration(LEADER, { email: PERSONAL });
    await db.doc(`registrationRequests/${a.requestId}`).update({ pendingUntil: Timestamp.fromMillis(Date.now() - 1000) });
    await expectReason(approve(a.requestId), "request_expired");
    expect(await expireStaleRegistrations()).toBe(1);
    expect((await user(LEADER)).status).toBe("unregistered");
    expect((await db.doc(`loginIds/${loginIdKey(PERSONAL)}`).get()).exists).toBe(false);

    const b = await applyForRegistration(OTHER, { email: "b@example.com" });
    await approve(b.requestId);
    const tok = signLink((await linksOf(b.requestId))[0].data.link);
    await db.doc(`registrationRequests/${b.requestId}`).update({ "approval.completeBy": Timestamp.fromMillis(Date.now() - 1000) });
    await expectReason(complete(tok), "link_invalid");
    await expectReason(decideRegistrationDef.handler(chair({ requestId: b.requestId, decision: "resend" })), "request_expired");
    expect(await expireStaleRegistrations()).toBe(1);
    expect((await db.doc(`registrationRequests/${b.requestId}`).get()).get("status")).toBe("expired");
    expect((await user(OTHER)).status).toBe("unregistered");
  });

  it("proof is bound to the anonymous session and used once; a new request number voids older proofs", async () => {
    const { checkId } = await verifyRegistrationEmail(L(LEADER), PERSONAL, "anon-a");
    const body = { checkId, name: "홍길동", memberNo: "1234", phone: "4085551234" };
    await expectReason(submitRegistrationDef.handler(anonReq(body, "anon-b")), "check_invalid");
    await expectReason(submitRegistrationDef.handler(anonReq({ ...body, memberNo: "12a" }, "anon-a")), "invalid_member_no");
    await expectReason(submitRegistrationDef.handler(anonReq({ ...body, phone: "12345" }, "anon-a")), "invalid_phone");
    await expectReason(submitRegistrationDef.handler(staffReq(body, chairUid)), "anonymous_required");
    await submitRegistrationDef.handler(anonReq(body, "anon-a"));
    await expectReason(submitRegistrationDef.handler(anonReq(body, "anon-a")), "already_pending");
  });

  it("wrong codes count; 5 tries lock; the code step answers the same whether or not the address is taken", async () => {
    await registerFully(OTHER, PERSONAL);
    const s1 = await sendRegistrationEmailCodeDef.handler(anonReq({ loginId: L(LEADER), email: PERSONAL }));
    const s2 = await sendRegistrationEmailCodeDef.handler(anonReq({ loginId: L(LEADER), email: "free@example.com" }));
    expect(Object.keys(s1).sort()).toEqual(Object.keys(s2).sort());
    for (let i = 0; i < 5; i++) await expectReason(verifyRegistrationEmailCodeDef.handler(anonReq({ checkId: s2.checkId, code: "000000" })), "code_invalid");
    await expectReason(verifyRegistrationEmailCodeDef.handler(anonReq({ checkId: s2.checkId, code: await lastCodeTo("free@example.com") })), "code_locked");
  });
});

describe("one personal email per account (9.14.9)", () => {
  it("conflict shown only after the code: committee/department and state, no holder data; other email works", async () => {
    await registerFully(OTHER, PERSONAL);
    const v = await verifyRegistrationEmail(L(LEADER), PERSONAL, "anon-x");
    expect(v.conflict).toEqual({ label: `${OTHER} label`, accountType: "dept", committeeName: "위원회10", state: "active" });
    expect(JSON.stringify(v.conflict)).not.toContain("홍길동");
    await expectReason(submitRegistrationDef.handler(anonReq({ checkId: v.checkId, name: "김", memberNo: "1", phone: "4085551234" }, "anon-x")), "email_taken");
    const ok = await applyForRegistration(LEADER, { email: "mine@example.com", anon: "anon-x" });
    expect((await user(LEADER)).status).toBe("pending_approval");
    expect(ok.requestId).toBe(`${LEADER}_1`);
  });

  it("two accounts submitting the same address at once: exactly one wins", async () => {
    const a = await verifyRegistrationEmail(L(LEADER), PERSONAL, "anon-a");
    const b = await verifyRegistrationEmail(L(OTHER), PERSONAL, "anon-b");
    const body = { name: "홍", memberNo: "1", phone: "4085551234" };
    const rs = await Promise.allSettled([
      submitRegistrationDef.handler(anonReq({ ...body, checkId: a.checkId }, "anon-a")),
      submitRegistrationDef.handler(anonReq({ ...body, checkId: b.checkId }, "anon-b")),
    ]);
    expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const statuses = [(await user(LEADER)).status, (await user(OTHER)).status].sort();
    expect(statuses).toEqual(["pending_approval", "unregistered"]);
  });

  it("release request -> chair confirms the current holder and resets -> the address is free", async () => {
    await registerFully(OTHER, PERSONAL);
    const v = await verifyRegistrationEmail(L(LEADER), PERSONAL, "anon-x");
    const req = { checkId: v.checkId, name: "김새담", memberNo: "55", phone: "4085550000" };
    expect(await requestAccountReleaseDef.handler(anonReq(req, "anon-x"))).toEqual({ status: "requested" });
    const mail = await lastMail("release_request");
    expect(mail.to).toEqual([{ kind: "account", accountId: CHAIR, holderRound: 1 }]);
    expect(mail.data).toMatchObject({ targetAccountId: OTHER, forLabel: `${LEADER} label` });
    // One open request per conflicting account (a second one sends no new mail).
    const v2 = await verifyRegistrationEmail(L(LEADER), PERSONAL, "anon-y");
    expect(await requestAccountReleaseDef.handler(anonReq({ ...req, checkId: v2.checkId }, "anon-y"))).toEqual({ status: "already_requested" });
    expect(await mailsOfType("release_request")).toHaveLength(1);

    const list = await listReleaseRequestsDef.handler(chair({}));
    expect(list.requests).toHaveLength(1);
    const item = list.requests[0];
    expect(item).toMatchObject({ targetAccountId: OTHER, conflictKind: "alias", conflictState: "active", targetStatus: "active", canDecide: true });
    await expectReason(decideReleaseRequestDef.handler(chair({ requestId: item.requestId, decision: "reset" })), "method_required");
    const out = await decideReleaseRequestDef.handler(chair({ requestId: item.requestId, decision: "reset", method: "church_phone", reason: "개인 이메일 이전 요청" }));
    expect(out.status).toBe("released");
    expect((await user(OTHER)).status).toBe("unregistered");
    expect((await db.doc(`loginIds/${loginIdKey(PERSONAL)}`).get()).exists).toBe(false);
    const rr = (await db.doc(`releaseRequests/${item.requestId}`).get()).data()!;
    expect(rr).toMatchObject({ status: "released", outcome: "reset", email: null });
    expect(rr.decision.method).toBe("church_phone");
    expect((await lastMail("release_request_result")).data).toEqual({ result: "released" });
    // The applicant can now register with that address.
    await applyForRegistration(LEADER, { email: PERSONAL, anon: "anon-z" });
    expect((await user(LEADER)).status).toBe("pending_approval");
  });

  it("pending conflict -> [그 신청 반려]; primary conflict -> closed with guidance; [거절]; 14-day expiry", async () => {
    await applyForRegistration(OTHER, { email: PERSONAL });
    const v = await verifyRegistrationEmail(L(LEADER), PERSONAL, "anon-x");
    expect(v.conflict?.state).toBe("pending");
    await requestAccountReleaseDef.handler(anonReq({ checkId: v.checkId, name: "김", memberNo: "5", phone: "4085550000" }, "anon-x"));
    const [p] = (await listReleaseRequestsDef.handler(chair({}))).requests;
    await expectReason(decideReleaseRequestDef.handler(chair({ requestId: p.requestId, decision: "reset", method: "in_person" })), "not_active_alias");
    await decideReleaseRequestDef.handler(chair({ requestId: p.requestId, decision: "reject_registration", method: "in_person" }));
    expect((await user(OTHER)).status).toBe("unregistered");
    expect((await db.doc(`registrationRequests/${OTHER}_1`).get()).get("status")).toBe("rejected");

    // Primary login id of another account.
    const t = await verifyRegistrationEmail(L(LEADER), L("training"), "anon-t");
    expect(t.conflict).toMatchObject({ accountType: "dept", state: "active" });
    await requestAccountReleaseDef.handler(anonReq({ checkId: t.checkId, name: "김", memberNo: "5", phone: "4085550000" }, "anon-t"));
    const [q] = (await listReleaseRequestsDef.handler(chair({}))).requests;
    expect(q.conflictKind).toBe("primary");
    await expectReason(decideReleaseRequestDef.handler(chair({ requestId: q.requestId, decision: "reset", method: "in_person" })), "primary_login_id");
    expect(await decideReleaseRequestDef.handler(chair({ requestId: q.requestId, decision: "close_primary" }))).toEqual({ status: "closed" });
    expect((await lastMail("release_request_result")).data).toEqual({ result: "primary" });

    // Refuse, and the 14-day expiry.
    await registerFully(OTHER, "c@example.com");
    const c1 = await verifyRegistrationEmail(L(LEADER), "c@example.com", "anon-c1");
    await requestAccountReleaseDef.handler(anonReq({ checkId: c1.checkId, name: "김", memberNo: "5", phone: "4085550000" }, "anon-c1"));
    const [c] = (await listReleaseRequestsDef.handler(chair({}))).requests;
    await expectReason(decideReleaseRequestDef.handler(chair({ requestId: c.requestId, decision: "reject" })), "reason_required");
    await decideReleaseRequestDef.handler(chair({ requestId: c.requestId, decision: "reject", reason: "담당자가 이전을 원하지 않습니다" }));
    expect((await lastMail("release_request_result")).data).toEqual({ result: "refused" });
    expect((await user(OTHER)).status).toBe("active");

    const c2 = await verifyRegistrationEmail(L(LEADER), "c@example.com", "anon-c2");
    await requestAccountReleaseDef.handler(anonReq({ checkId: c2.checkId, name: "김", memberNo: "5", phone: "4085550000" }, "anon-c2"));
    const [e] = (await listReleaseRequestsDef.handler(admin({}))).requests;
    await db.doc(`releaseRequests/${e.requestId}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await expireStaleRegistrations();
    expect((await db.doc(`releaseRequests/${e.requestId}`).get()).data()).toMatchObject({ status: "expired", email: null });
  });
});

describe("release request from a holder changing the login alias (내 정보, 9.14.9)", () => {
  it("accepts the signed alias_release proof from a staff session; refuses a bad or stale one", async () => {
    await registerFully(OTHER, PERSONAL);
    const proof = (over: Record<string, unknown> = {}) =>
      signToken({ p: "alias_release", exp: expIn(1), a: "training", r: 1, e: PERSONAL, c: OTHER, ...over });
    await expectReason(requestAccountReleaseDef.handler(staffReq({ aliasChangeProof: proof({ p: "x" }) }, "uid-training")), "proof_invalid");
    await expectReason(requestAccountReleaseDef.handler(staffReq({ aliasChangeProof: proof({ r: 9 }) }, "uid-training")), "proof_invalid");
    expect(await requestAccountReleaseDef.handler(staffReq({ aliasChangeProof: proof() }, "uid-training"))).toEqual({ status: "requested" });
    const [item] = (await listReleaseRequestsDef.handler(chair({}))).requests;
    expect(item).toMatchObject({ targetAccountId: OTHER, forAccountId: "training", source: "alias_change" });
  });
});

describe("registration policy (9.14.4 운영의 등록 정책)", () => {
  it("enforce: temporary id and missing handover refuse the code; approval freezes the handover; a later change kills the links", async () => {
    await setPolicy("enforce");
    await expectReason(sendRegistrationEmailCodeDef.handler(anonReq({ loginId: L(LEADER), email: PERSONAL })), "registration_blocked");
    const REAL = "newlife.leader@kepc.org";
    await reserveLoginId(LEADER, REAL, { loginIdVersion: 2 });
    await expectReason(sendRegistrationEmailCodeDef.handler(anonReq({ loginId: REAL, email: PERSONAL })), "registration_blocked");
    const handover = { holderRound: 1, loginIdVersion: 2, loginId: REAL, kind: "org_mailbox", confirmedBy: { accountId: "admin", authUid: adminUid, holderRound: 1, holderName: null }, confirmedAt: Timestamp.now() };
    await db.doc(`users/${LEADER}`).update({ mailboxHandover: handover });
    const { requestId } = await applyForRegistration(LEADER, { email: PERSONAL, loginId: REAL });
    expect((await listRegistrationRequestsDef.handler(chair({}))).requests[0].accountEmailCheck).toEqual({ ok: true, how: "handover:org_mailbox" });
    await approve(requestId);
    const r = (await db.doc(`registrationRequests/${requestId}`).get()).data()!;
    expect(r.approval).toMatchObject({ accountEmail: REAL, personalEmail: PERSONAL, accountEmailMethod: "handover:org_mailbox", personalEmailMethod: "church_phone" });
    // The handover is confirmed again (a new record): the frozen approval no longer matches.
    await db.doc(`users/${LEADER}`).update({ mailboxHandover: { ...handover, confirmedAt: Timestamp.fromMillis(Date.now() + 1000) } });
    await expectReason(complete(signLink((await linksOf(requestId))[0].data.link)), "link_invalid");
  });
});

describe("migration 1.19", () => {
  it("voids old pending requests, tells the applicant, cleans removed fields; idempotent", async () => {
    await db.doc(`users/${LEADER}`).update({ status: "pending_approval", registrationRequestNo: 1, initialLoginUntil: Timestamp.now(), initialLoginFailures: 2, registrationGrantNo: 3, currentInitialChallengeId: "c1" });
    await db.doc("registrationRequests/old1").set({
      kind: "registration", source: "initial", accountId: LEADER, label: "x", holderRound: 1, requestNo: 1, status: "pending",
      applicant: { name: "a", phone: "1", emails: ["old@example.com"] }, createdAt: Timestamp.now(),
    });
    await db.doc("initialLoginChallenges/c1").set({ accountId: LEADER, status: "pending" });
    const r = await migrateRegistration119();
    expect(r.voidedRequests).toEqual(["old1"]);
    expect(r.deletedChallenges).toBe(1);
    const u = await user(LEADER);
    expect(u.status).toBe("unregistered");
    for (const f of ["initialLoginUntil", "initialLoginFailures", "registrationGrantNo", "currentInitialChallengeId"]) expect(u[f]).toBeUndefined();
    expect((await lastMail("registration_reapply")).to).toEqual([{ kind: "address", email: "old@example.com" }]);
    const again = await migrateRegistration119();
    expect(again.voidedRequests).toEqual([]);
    expect(again.cleanedAccounts).toEqual([]);
    void anonToken;
  });
});
