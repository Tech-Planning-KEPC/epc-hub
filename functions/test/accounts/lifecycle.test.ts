// 9.4 reset (blocked / 3 steps / resume), 9.5 quarantine, 9.9 suspend + last admin/finance guards, 9.12 reactivation, 9.3 reissue.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/mail/contract", () => ({ reexpandNoRecipientEvents: vi.fn(async () => undefined) }));

import { db } from "../../src/lib/firebase";
import { requireStaff } from "../../src/lib/session";
import {
  adminBulkResetAccountsDef,
  adminQuarantineAccountDef,
  adminReactivateAccountDef,
  adminResetAccountDef,
  adminSetAccountStatusDef,
} from "../../src/accounts/lifecycle";
import { adminReissueRegistrationDef, adminBulkCreateAccountsDef, adminCreateAccountDef } from "../../src/accounts/admin";
import { decideRegistrationDef } from "../../src/accounts/registration";
import { completeRegistrationDef } from "../../src/accounts/credentialFns";
import { prepareEnsurePositionAccount } from "../../src/accounts/contract";
import { ensureAccounts, specsFromFirestore } from "../../src/accounts/create";
import { authOps } from "../../src/accounts/authOps";
import { resetEmulators, seedActiveAccount, addVerifiedNotifyEmail, fakeRequest, staffToken } from "../helpers";
import { authAccount, expectReason, lastMail, mailsOfType, noAuthReq, rid, seedOrg, seedUnregistered, signLink, staffReq, user } from "./util";

const REASON = "담당자 교체 (연말)";
let adminUid: string;
const asAdmin = <T>(data: T, opts: Parameters<typeof staffToken>[1] = {}) => staffReq(data, adminUid, { totp: true, ...opts });

describe("account lifecycle", () => {
  beforeEach(async () => {
    await resetEmulators();
    adminUid = await seedActiveAccount("admin", "admin", null);
    await db.doc("settings/admins").set({ active: ["admin"] });
    await seedOrg({ code: "10", chairId: "ev-chair" }, [{ code: "10.1", leaderId: "lead-a" }, { code: "10.2", leaderId: "lead-b" }]);
    await seedActiveAccount("ev-chair", "chair", "10");
  });
  afterEach(() => vi.restoreAllMocks());

  it("reset is refused while claims are assigned (mail once per day) and refused for redirect targets", async () => {
    await seedActiveAccount("lead-a", "dept", "10.1");
    await db.doc("users/lead-a").update({ openAssignments: 2 });
    await db.doc("claims/c1").set({ claimNo: "2026-0001", status: "dept_review", currentAssigneeIds: ["lead-a"] });
    const r = await adminResetAccountDef.handler(asAdmin({ accountId: "lead-a", reason: REASON }));
    expect(r).toMatchObject({ result: "blocked", reason: "open_assignments", openCount: 2, openClaims: [{ claimId: "c1", claimNo: "2026-0001" }] });
    await adminResetAccountDef.handler(asAdmin({ accountId: "lead-a", reason: REASON }));
    const mails = await mailsOfType("reset_blocked_pending");
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toEqual([{ kind: "account", accountId: "lead-a", holderRound: 1 }]);
    expect(mails[0].cc).toEqual([{ kind: "admins" }]);
    expect((await user("lead-a")).status).toBe("active");

    await seedActiveAccount("lead-b", "dept", "10.2");
    await db.doc("departments/10.1").update({ redirect: { toDeptCode: "10.2", toId: "lead-b", reason: "미선출" } });
    await expectReason(adminResetAccountDef.handler(asAdmin({ accountId: "lead-b", reason: REASON })), "redirect_target");
  });

  it("reset: sessions die in step 1, emails removed, new holder round, initial login reopened, chair notified", async () => {
    const uid = await seedActiveAccount("lead-a", "dept", "10.1", { holderName: "김부장" });
    await addVerifiedNotifyEmail("lead-a", "kim@example.com");
    const r = await adminResetAccountDef.handler(asAdmin({ accountId: "lead-a", reason: REASON }));
    expect(r.result).toBe("reset");
    const u = await user("lead-a");
    expect(u).toMatchObject({ status: "unregistered", authUid: null, holderRound: 2, holderName: null, initialLoginFailures: 0 });
    expect(u.credentialControl.epoch).toBe(1);
    expect((await authAccount(uid)).status).toBe("retired");
    await expectReason(requireStaff(fakeRequest({}, staffToken(uid))), "login_not_active");
    expect((await db.collection("users/lead-a/notifyEmails").get()).size).toBe(0);
    expect((await lastMail("notify_email_removed")).to).toEqual([{ kind: "address", email: "kim@example.com" }]);
    expect((await lastMail("leader_account_reset")).to).toEqual([{ kind: "account", accountId: "ev-chair", holderRound: 1 }]);
    const audit = await db.collection("auditLogs").where("action", "==", "account.reset").get();
    expect(audit.docs[0].get("details").previousHolderName).toBe("김부장");
  });

  it("reset step 2 failure leaves the account resetting; pressing again resumes", async () => {
    await seedActiveAccount("lead-a", "dept", "10.1", { createAuthUser: true });
    const spy = vi.spyOn(authOps, "disableLoginUser").mockRejectedValue(new Error("auth down"));
    await expectReason(adminResetAccountDef.handler(asAdmin({ accountId: "lead-a", reason: REASON })), "reset_incomplete");
    expect((await user("lead-a")).status).toBe("resetting");
    // A new assignment while resetting does not block the resume.
    await db.doc("users/lead-a").update({ openAssignments: 1 });
    spy.mockRestore();
    const r = await adminResetAccountDef.handler(asAdmin({ accountId: "lead-a", reason: REASON }));
    expect(r.result).toBe("reset");
    expect((await user("lead-a")).status).toBe("unregistered");
  });

  it("finance: the only finance account cannot be reset/suspended with open finance work; quarantine is allowed with an alarm", async () => {
    await seedActiveAccount("finance", "finance", null);
    await db.doc("roles/finance").set({ activeAccounts: 1, openWork: 3 });
    const r = await adminResetAccountDef.handler(asAdmin({ accountId: "finance", reason: REASON }));
    expect(r).toMatchObject({ result: "blocked", reason: "finance_open_work", openCount: 3 });
    await expectReason(adminSetAccountStatusDef.handler(asAdmin({ accountId: "finance", status: "disabled", reason: REASON })), "last_finance_has_work");
    // With a second active finance account it is allowed.
    await seedActiveAccount("finance-2", "finance", null);
    await db.doc("roles/finance").set({ activeAccounts: 2, openWork: 3 });
    await adminSetAccountStatusDef.handler(asAdmin({ accountId: "finance-2", status: "disabled", reason: REASON }));
    expect((await db.doc("roles/finance").get()).get("activeAccounts")).toBe(1);
    await adminQuarantineAccountDef.handler(asAdmin({ accountId: "finance", reason: "의심 로그인 발견" }));
    expect((await user("finance")).status).toBe("resetting");
    expect((await lastMail("last_finance_quarantined")).data).toEqual({ openWork: 3 });
    expect((await db.doc("roles/finance").get()).get("activeAccounts")).toBe(0);
  });

  it("admins: no self action, last active admin protected for reset/suspend/quarantine", async () => {
    await expectReason(adminQuarantineAccountDef.handler(asAdmin({ accountId: "admin", reason: "자기 자신 격리" })), "self_action");
    const a2 = await seedActiveAccount("admin-2", "admin", null);
    await db.doc("settings/admins").set({ active: ["admin", "admin-2"] });
    await adminSetAccountStatusDef.handler(asAdmin({ accountId: "admin-2", status: "disabled", reason: REASON }));
    expect((await db.doc("settings/admins").get()).get("active")).toEqual(["admin"]);
    // admin-2 (now disabled) cannot act any more.
    await expectReason(requireStaff(fakeRequest({}, staffToken(a2, { totp: true }))), "login_not_active");
    // Suspend/reset of chair or dept accounts is not allowed (reset is).
    await seedActiveAccount("lead-a", "dept", "10.1");
    await expectReason(adminSetAccountStatusDef.handler(asAdmin({ accountId: "lead-a", status: "disabled", reason: REASON })), "cannot_suspend_position");
  });

  it("quarantine kills sessions at once; a later reset re-checks open assignments", async () => {
    const uid = await seedActiveAccount("lead-a", "dept", "10.1");
    await db.doc("users/lead-a").update({ openAssignments: 1 });
    await adminQuarantineAccountDef.handler(asAdmin({ accountId: "lead-a", reason: "잘못 등록된 사람" }));
    await expectReason(requireStaff(fakeRequest({}, staffToken(uid))), "login_not_active");
    const r = await adminResetAccountDef.handler(asAdmin({ accountId: "lead-a", reason: REASON }));
    expect(r.result).toBe("blocked");
    await db.doc("users/lead-a").update({ openAssignments: 0 });
    expect((await adminResetAccountDef.handler(asAdmin({ accountId: "lead-a", reason: REASON }))).result).toBe("reset");
  });

  it("suspend -> reactivate -> admin approves -> new login (never the old one)", async () => {
    const oldUid = await seedActiveAccount("finance", "finance", null);
    await db.doc("roles/finance").set({ activeAccounts: 1, openWork: 0 });
    await addVerifiedNotifyEmail("finance", "fin@example.com");
    await adminSetAccountStatusDef.handler(asAdmin({ accountId: "finance", status: "disabled", reason: REASON }));
    const re = await adminReactivateAccountDef.handler(asAdmin({ accountId: "finance" }));
    expect((await user("finance")).status).toBe("pending_approval");
    await decideRegistrationDef.handler(asAdmin({ requestId: re.requestId, decision: "approve", method: "대면", deliveryEmail: "fin@example.com" }));
    const token = signLink((await lastMail("registration_approved")).data.link);
    await completeRegistrationDef.handler(noAuthReq({ requestId: rid(), token, newPassword: "back again phrase" }));
    const u = await user("finance");
    expect(u.status).toBe("active");
    expect(u.authUid).not.toBe(oldUid);
    expect((await db.doc("roles/finance").get()).get("activeAccounts")).toBe(1);
  });

  it("reissue reopens initial login for an unregistered account; bulk reset reports each result", async () => {
    await seedUnregistered("lead-a", "dept", "10.1", { initialLoginFailures: 5, initialLoginUntil: new Date(Date.now() - 1000) });
    await adminReissueRegistrationDef.handler(asAdmin({ accountId: "lead-a" }));
    const u = await user("lead-a");
    expect(u.initialLoginFailures).toBe(0);
    expect(u.initialLoginUntil.toMillis()).toBeGreaterThan(Date.now() + 13 * 86400_000);

    await seedActiveAccount("lead-b", "dept", "10.2");
    await db.doc("users/lead-b").update({ openAssignments: 1 });
    const res = await adminBulkResetAccountsDef.handler(asAdmin({ accountIds: ["lead-a", "lead-b", "ev-chair"], reason: REASON }));
    expect(res.results.map((r: any) => [r.accountId, r.result])).toEqual([
      ["lead-a", "reset"],
      ["lead-b", "blocked"],
      ["ev-chair", "reset"],
    ]);
  });

  it("bulk create is idempotent; contract creates unregistered accounts; extra finance/admin ids validated", async () => {
    const r1 = await adminBulkCreateAccountsDef.handler(asAdmin({}));
    expect(r1.created.sort()).toEqual(["finance", "lead-a", "lead-b"]);
    expect(r1.existing).toEqual(["ev-chair"]);
    const r2 = await adminBulkCreateAccountsDef.handler(asAdmin({}));
    expect(r2.created).toEqual([]);
    expect((await user("lead-a")).status).toBe("unregistered");
    await expectReason(adminCreateAccountDef.handler(asAdmin({ accountType: "finance", accountId: "admin-3" })), "invalid_account_id");
    await adminCreateAccountDef.handler(asAdmin({ accountType: "admin", accountId: "admin-2" }));
    expect((await user("admin-2")).label).toBe("관리자 2");
    // 9.12: the bulk run re-checks the admin login inside each chunk transaction (quarantined mid-run -> no writes).
    await db.doc("users/lead-a").delete();
    await db.doc(`authAccounts/${adminUid}`).update({ status: "retired" });
    await expectReason(ensureAccounts(await specsFromFirestore(), { uid: adminUid, accountId: "admin", accountType: "admin", scopeCode: null, authTime: Math.floor(Date.now() / 1000) }), "login_not_active");
    expect((await db.doc("users/lead-a").get()).exists).toBe(false);
    expect((await ensureAccounts(await specsFromFirestore(), "system")).created).toEqual(["lead-a"]);
    await db.runTransaction(async (tx) => {
      const p = await prepareEnsurePositionAccount(tx, { accountId: "new-dept", accountType: "dept", scopeCode: "10.3", label: "새 부서 부장" });
      expect(p.exists).toBe(false);
      p.commit(tx, "system");
    });
    expect((await user("new-dept")).status).toBe("unregistered");
  });
});
