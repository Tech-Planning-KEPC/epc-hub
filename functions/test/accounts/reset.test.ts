// 9.14.3 account reset (resetAccounts) with 9.14.10 C (transition order, work stays) and D (chair limits, privacy).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/mail/contract", () => ({ reexpandNoRecipientEvents: vi.fn(async () => undefined) }));

import { auth, db, Timestamp } from "../../src/lib/firebase";
import { requireStaff } from "../../src/lib/session";
import { pacificDate } from "../../src/shared/time";
import { checkChairResetRedirects, resetAccountsCore, resetAccountsDef } from "../../src/accounts/reset";
import { prepareSetActiveAliasTx, lookupAddress } from "../../src/accounts/addressReservations";
import * as signatureLedger from "../../src/signatures/ledger";
import { authOps } from "../../src/accounts/authOps";
import { planCodeScrub, scrubDueAddressMails, SCRUBBED_ADDRESS } from "../../src/mail/scrub";
import { resetEmulators, seedActiveAccount, addVerifiedNotifyEmail, fakeRequest, staffToken } from "../helpers";
import { authAccount, expectReason, lastMail, mailsOfType, rid, seedOrg, seedUnregistered, staffReq, user } from "./util";

const REASON = "담당자 교체 (연말)";
let adminUid: string;
let chairUid: string;
const asAdmin = <T>(data: T) => staffReq(data, adminUid, { totp: true });
const asChair = <T>(data: T, opts: Parameters<typeof staffToken>[1] = {}) => staffReq(data, chairUid, opts);
const reset = (ids: string[], requestId = rid()) => resetAccountsDef.handler(asAdmin({ accountIds: ids, reason: REASON, requestId }));

async function setAlias(accountId: string, address: string) {
  await db.runTransaction(async (tx) => {
    const r = await prepareSetActiveAliasTx(tx, { accountId, address });
    if (!r.ok) throw new Error(r.reason);
    r.apply();
  });
}

describe("resetAccounts (9.14.3)", () => {
  beforeEach(async () => {
    await resetEmulators();
    adminUid = await seedActiveAccount("admin", "admin", null);
    await db.doc("settings/admins").set({ active: ["admin"] });
    await seedOrg({ code: "10", chairId: "ev-chair" }, [
      { code: "10.1", leaderId: "lead-a" },
      { code: "10.2", leaderId: "lead-b" },
      { code: "10.3", leaderId: "lead-c" },
    ]);
    chairUid = await seedActiveAccount("ev-chair", "chair", "10");
  });
  afterEach(() => vi.restoreAllMocks());

  it("admin reset: claims stay assigned, holder data wiped, sessions die, alias freed, mails sent", async () => {
    const uid = await seedActiveAccount("lead-a", "dept", "10.1", { holderName: "김부장" });
    await db.doc("users/lead-a").update({ openAssignments: 2, holderPhone: "+12135550100", holderMemberNo: "1234" });
    await db.doc("claims/c1").set({ claimNo: "2026-0001", status: "dept_review", currentAssigneeIds: ["lead-a"], assignee: { accountId: "lead-a", stage: "dept" } });
    await db.doc("users/lead-a/holders/1").set({ round: 1, holderName: "김부장", holderPhone: "+12135550100", activatedAt: Timestamp.now(), nameHistory: [{ from: "a", to: "b" }] });
    await addVerifiedNotifyEmail("lead-a", "kim@example.com");
    await setAlias("lead-a", "kim.personal@example.com");
    await db.doc("registrationRequests/old-1").set({ accountId: "lead-a", status: "completed", applicant: { name: "김부장", phone: "x", emails: ["kim@example.com"] } });
    await db.doc("registrationEmailChecks/chk-1").set({ accountId: "lead-a", email: "kim.personal@example.com" });
    await db.doc("recoveryDeliveries/rd-1").set({ accountId: "lead-a", email: "kim@example.com" });

    const r = await reset(["lead-a"]);
    expect(r.results).toEqual([{ accountId: "lead-a", outcome: "reset", openAssignments: 2 }]);

    const u = await user("lead-a");
    expect(u).toMatchObject({ status: "unregistered", authUid: null, holderRound: 2, registrationRequestNo: 2, holderName: null, holderPhone: null, holderMemberNo: null, loginAlias: null, openAssignments: 2 });
    expect(u.credentialControl.epoch).toBe(1);
    expect((await authAccount(uid)).status).toBe("retired");
    await expectReason(requireStaff(fakeRequest({}, staffToken(uid))), "login_not_active");
    // Assigned claim untouched.
    expect((await db.doc("claims/c1").get()).data()).toMatchObject({ status: "dept_review", currentAssigneeIds: ["lead-a"] });
    // Alias released (personal email login ends).
    expect((await lookupAddress("kim.personal@example.com"))?.owner ?? null).toBeNull();
    // Holder data.
    expect((await db.collection("users/lead-a/notifyEmails").get()).size).toBe(0);
    const h = (await db.doc("users/lead-a/holders/1").get()).data()!;
    expect(Object.keys(h).sort()).toEqual(["endedAt", "resetBy", "round", "startedAt"]);
    expect(h.resetBy).toEqual({ accountId: "admin", accountType: "admin" });
    expect((await db.doc("registrationRequests/old-1").get()).get("applicant")).toBeNull();
    expect((await db.doc("registrationEmailChecks/chk-1").get()).exists).toBe(false);
    expect((await db.doc("recoveryDeliveries/rd-1").get()).exists).toBe(false);
    // Audit without the previous holder name.
    const audit = (await db.collection("auditLogs").where("action", "==", "account.reset").get()).docs[0].data();
    expect(JSON.stringify(audit)).not.toContain("김부장");
    expect(audit.details).toMatchObject({ previousHolderRound: 1, newHolderRound: 2, openAssignments: 2, source: "manual" });
    // Mails: notify-ended to both previous addresses (scrub marked), chair gets the N-claims mail.
    const ended = await lastMail("reset_notify_ended");
    expect(ended.to).toEqual(
      expect.arrayContaining([
        { kind: "address", email: "kim@example.com" },
        { kind: "address", email: "kim.personal@example.com" },
      ]),
    );
    expect(ended.scrubAddresses).toBe(true);
    expect(ended.addressScrubDueAt.toMillis()).toBeGreaterThan(Date.now() + 6 * 86400_000);
    const chairMail = await lastMail("account_reset_pending_claims");
    expect(chairMail.to).toEqual([{ kind: "account", accountId: "ev-chair", holderRound: 1 }]);
    expect(chairMail.data).toMatchObject({ accountId: "lead-a", openCount: 2 });
    expect(await mailsOfType("chair_reset_notice")).toHaveLength(0);
  });

  it("skips: self, last admin, redirect target, already unregistered, closed; others still processed", async () => {
    await seedActiveAccount("lead-a", "dept", "10.1");
    await seedActiveAccount("lead-b", "dept", "10.2");
    await seedUnregistered("lead-c", "dept", "10.3");
    await seedActiveAccount("old-x", "dept", "10.9");
    await db.doc("users/old-x").update({ status: "closed" });
    await db.doc("departments/10.1").update({ redirect: { toDeptCode: "10.2", toId: "lead-b", reason: "출장", setBy: { accountId: "ev-chair", authUid: chairUid }, setAt: Timestamp.now() } });
    const r = await reset(["admin", "lead-b", "lead-c", "old-x", "lead-a", "ev-chair"]);
    expect(r.results.map((x: any) => [x.accountId, x.outcome, x.reason])).toEqual([
      ["admin", "skipped", "self"],
      ["lead-b", "skipped", "redirect_target"],
      ["lead-c", "skipped", "already_unregistered"],
      ["old-x", "skipped", "closed"],
      ["lead-a", "reset", undefined],
      ["ev-chair", "reset", undefined],
    ]);
    // Last active admin (by another admin who is no longer in settings/admins).
    const a2 = await seedActiveAccount("admin-2", "admin", null);
    const r2 = await resetAccountsDef.handler(staffReq({ accountIds: ["admin"], reason: REASON, requestId: rid() }, a2, { totp: true }));
    expect(r2.results[0]).toMatchObject({ outcome: "skipped", reason: "last_admin" });
  });

  it("chair: own committee dept accounts only; admin is told; ≤5 per request and per committee per day", async () => {
    await seedOrg({ code: "20", chairId: "mi-chair" }, [{ code: "20.1", leaderId: "lead-m" }]);
    await seedActiveAccount("lead-m", "dept", "20.1");
    for (const id of ["lead-a", "lead-b", "lead-c"]) await seedActiveAccount(id, "dept", `10.${id === "lead-a" ? 1 : id === "lead-b" ? 2 : 3}`);
    await seedActiveAccount("finance", "finance", null);
    const req1 = rid();
    const r = await resetAccountsDef.handler(asChair({ accountIds: ["lead-a", "lead-m", "finance", "ev-chair"], reason: REASON, requestId: req1 }));
    expect(r.results.map((x: any) => [x.accountId, x.outcome, x.reason])).toEqual([
      ["lead-a", "reset", undefined],
      ["lead-m", "failed", "forbidden"],
      ["finance", "failed", "forbidden"],
      ["ev-chair", "failed", "forbidden"],
    ]);
    expect((await lastMail("chair_reset_notice")).data).toMatchObject({ chairAccountId: "ev-chair", accountId: "lead-a" });
    // The chair did it: no "N claims" mail to the chair.
    expect(await mailsOfType("account_reset_pending_claims")).toHaveLength(0);
    // Same request again: nothing counted twice, same result.
    const again = await resetAccountsDef.handler(asChair({ accountIds: ["lead-a"], reason: REASON, requestId: req1 }));
    expect(again.results).toEqual([{ accountId: "lead-a", outcome: "reset", openAssignments: 0 }]);
    const day = (await db.doc(`chairResetDaily/10_${pacificDate(new Date())}`).get()).data()!;
    expect(day.accountIds).toEqual(["lead-a"]);
    // Per request limit.
    await expectReason(resetAccountsDef.handler(asChair({ accountIds: ["acc-1", "acc-2", "acc-3", "acc-4", "acc-5", "acc-6"], reason: REASON, requestId: rid() })), "chair_request_limit");
    // Per committee per day: 4 more fit (lead-b, lead-c + 2 seeded), the 6th is refused up front.
    await seedOrg({ code: "10", chairId: "ev-chair" }, [{ code: "10.4", leaderId: "lead-d" }, { code: "10.5", leaderId: "lead-e" }, { code: "10.6", leaderId: "lead-f" }]);
    await seedActiveAccount("lead-d", "dept", "10.4");
    await seedActiveAccount("lead-e", "dept", "10.5");
    await seedActiveAccount("lead-f", "dept", "10.6");
    await expectReason(resetAccountsDef.handler(asChair({ accountIds: ["lead-b", "lead-c", "lead-d", "lead-e", "lead-f"], reason: REASON, requestId: rid() })), "chair_daily_limit");
    const ok = await resetAccountsDef.handler(asChair({ accountIds: ["lead-b", "lead-c", "lead-d", "lead-e"], reason: REASON, requestId: rid() }));
    expect(ok.results.every((x: any) => x.outcome === "reset")).toBe(true);
    // Admins have no limit.
    expect((await reset(["lead-f"])).results[0].outcome).toBe("reset");
  });

  it("chair needs a recent reauth; the per-target commit re-checks it", async () => {
    await seedActiveAccount("lead-a", "dept", "10.1");
    const old = Math.floor(Date.now() / 1000) - 600;
    await expectReason(resetAccountsDef.handler(asChair({ accountIds: ["lead-a"], reason: REASON, requestId: rid() }, { authTimeSec: old })), "reauth_required");
    // Core called with a stale session (e.g. by another callable): per-account failure, nothing changed.
    const s = { uid: chairUid, accountId: "ev-chair", accountType: "chair" as const, scopeCode: "10", authTime: old, mustChange: false };
    const r = await resetAccountsCore(s, { accountIds: ["lead-a"], reason: REASON, requestId: rid(), source: "release_request" });
    expect(r.results[0]).toMatchObject({ outcome: "failed", reason: "reauth_required" });
    expect((await user("lead-a")).status).toBe("active");
  });

  it("blocks the prior Auth login before waiting for signature ledger confirmation", async () => {
    const uid = await seedActiveAccount("lead-a", "dept", "10.1", { createAuthUser: true });
    const req = rid();
    const confirm = vi.spyOn(signatureLedger, "confirmSignatureDeletion").mockRejectedValueOnce(new Error("confirmation unavailable"));
    expect((await reset(["lead-a"], req)).results[0]).toMatchObject({ outcome: "failed", reason: "signature_ledger_pending" });
    expect((await user("lead-a")).status).toBe("resetting");
    expect((await authAccount(uid)).status).toBe("retired");
    expect((await db.doc("holderRevocations/lead-a_1").get()).exists).toBe(true);
    expect((await auth.getUser(uid)).disabled).toBe(true);
    confirm.mockRestore();
    expect((await reset(["lead-a"], req)).results[0].outcome).toBe("reset");
    expect((await user("lead-a")).holderRound).toBe(2);
  });

  it("step 2 failure: account stays resetting; the same requestId resumes and finishes", async () => {
    await seedActiveAccount("lead-a", "dept", "10.1", { createAuthUser: true });
    const spy = vi.spyOn(authOps, "disableLoginUser").mockRejectedValue(new Error("auth down"));
    const req = rid();
    const r1 = await reset(["lead-a"], req);
    expect(r1.results[0]).toMatchObject({ outcome: "failed", reason: "reset_incomplete" });
    expect((await user("lead-a")).status).toBe("resetting");
    spy.mockRestore();
    const r2 = await reset(["lead-a"], req);
    expect(r2.results[0]).toMatchObject({ outcome: "reset" });
    expect((await user("lead-a")).status).toBe("unregistered");
    expect((await reset(["lead-a"], req)).results[0]).toMatchObject({ outcome: "reset" });
    expect((await user("lead-a")).holderRound).toBe(2);
  });

  it("last processable finance account: reset goes through with an admin alarm", async () => {
    await seedActiveAccount("finance", "finance", null);
    await db.doc("roles/finance").set({ activeAccounts: 1, openWork: 3 });
    const r = await reset(["finance"]);
    expect(r.results[0].outcome).toBe("reset");
    expect((await lastMail("last_finance_reset")).data).toEqual({ accountId: "finance", openWork: 3 });
    expect((await db.doc("roles/finance").get()).get("activeAccounts")).toBe(0);
  });

  it("reset mail addresses are scrubbed when the job ends, or at the 7-day deadline", async () => {
    await seedActiveAccount("lead-a", "dept", "10.1");
    await addVerifiedNotifyEmail("lead-a", "kim@example.com");
    await reset(["lead-a"]);
    const ev = await lastMail("reset_notify_ended");
    await db.doc("mailJobs/j1").set({ eventId: ev.id, type: "reset_notify_ended", address: "kim@example.com", status: "sending" });
    await db.runTransaction(async (tx) => {
      const scrub = await planCodeScrub(tx, "reset_notify_ended", ev.id, "j1");
      tx.update(db.doc("mailJobs/j1"), { status: "sent" });
      scrub?.();
    });
    expect((await db.doc("mailJobs/j1").get()).get("address")).toBe(SCRUBBED_ADDRESS);
    const evAfter = (await db.doc(`mailEvents/${ev.id}`).get()).data()!;
    expect(evAfter.to).toEqual([]);
    expect(evAfter.addressScrubDueAt).toBeUndefined();

    // Deadline sweep: a queued job is cancelled and scrubbed.
    await db.doc("mailEvents/ev2").set({ type: "reset_notify_ended", to: [{ kind: "address", email: "x@example.com" }], status: "expanded", scrubAddresses: true, addressScrubDueAt: Timestamp.fromMillis(Date.now() - 1000) });
    await db.doc("mailJobs/j2").set({ eventId: "ev2", type: "reset_notify_ended", address: "x@example.com", status: "retry" });
    expect(await scrubDueAddressMails()).toEqual({ events: 1, jobs: 1 });
    expect((await db.doc("mailJobs/j2").get()).data()).toMatchObject({ status: "cancelled", address: SCRUBBED_ADDRESS });
    expect((await db.doc("mailEvents/ev2").get()).get("to")).toEqual([]);
  });

  it("previous holder's pending mail jobs are cancelled and their addresses removed", async () => {
    await seedActiveAccount("lead-a", "dept", "10.1");
    await db.doc("mailJobs/old-q").set({ eventId: "e0", type: "approval_request", address: "kim@example.com", status: "queued", source: { kind: "account", accountId: "lead-a", holderRound: 1 } });
    await db.doc("mailJobs/old-f").set({ eventId: "e0", type: "approval_request", address: "kim@example.com", status: "failed", source: { kind: "account", accountId: "lead-a", holderRound: 1 } });
    await reset(["lead-a"]);
    expect((await db.doc("mailJobs/old-q").get()).data()).toMatchObject({ status: "cancelled", address: SCRUBBED_ADDRESS });
    expect((await db.doc("mailJobs/old-f").get()).data()).toMatchObject({ status: "failed", address: SCRUBBED_ADDRESS });
  });

  it("watch: departments a chair reset and redirected to one leader the same day -> admin mail once", async () => {
    for (const [id, code] of [["lead-a", "10.1"], ["lead-b", "10.2"], ["lead-c", "10.3"]]) await seedActiveAccount(id, "dept", code);
    await resetAccountsDef.handler(asChair({ accountIds: ["lead-a", "lead-b"], reason: REASON, requestId: rid() }));
    const redirect = { toDeptCode: "10.3", toId: "lead-c", reason: "대행", setBy: { accountId: "ev-chair", authUid: chairUid }, setAt: Timestamp.now() };
    await db.doc("departments/10.1").update({ redirect });
    await db.doc("departments/10.2").update({ redirect });
    const today = pacificDate(new Date());
    expect(await checkChairResetRedirects(today)).toBe(1);
    expect(await checkChairResetRedirects(today)).toBe(0);
    expect((await lastMail("chair_reset_redirect_watch")).data).toMatchObject({ committeeCode: "10", toAccountId: "lead-c", departmentCodes: ["10.1", "10.2"] });
  });
});
