// Finders used by the jobs module's daily alerts (credential_op_stuck, initial_login_expired) + counter upkeep.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/mail/contract", () => ({ reexpandNoRecipientEvents: vi.fn(async () => undefined) }));

import { db, Timestamp } from "../../src/lib/firebase";
import { CLEANUP_STUCK_DAYS, findExpiredInitialLogins, findStuckCredentialOps } from "../../src/accounts/alerts";
import { changePasswordDef } from "../../src/accounts/credentialFns";
import { adminResetAccountDef } from "../../src/accounts/lifecycle";
import { resetEmulators, seedActiveAccount } from "../helpers";
import { lastMail, rid, seedOrg, seedUnregistered, staffReq } from "./util";

const DAY = 86400_000;
const ts = (ms: number) => Timestamp.fromMillis(ms);

function op(id: string, over: Record<string, unknown>) {
  return db.doc(`credentialOps/${id}`).set({
    opId: id,
    kind: "change",
    accountId: `acct-${id}`,
    accountType: "dept",
    status: "open",
    attempts: [],
    winnerUid: null,
    createdAt: ts(Date.now() - DAY),
    doneAt: null,
    needsCleanup: true,
    ...over,
  });
}

describe("accounts alerts for dailyJobs", () => {
  beforeEach(async () => {
    await resetEmulators();
  });
  afterEach(() => vi.restoreAllMocks());

  it("findStuckCredentialOps lists ops past expiry and ops whose cleanup never finished, not ones in progress", async () => {
    const now = Date.now();
    await op("in-progress", { expiresAt: ts(now + 3600_000) });
    await op("open-expired", { expiresAt: ts(now - 3600_000), attempts: [{ no: 1, uid: "u1", status: "pending" }] });
    await op("recent-done", { status: "done", doneAt: ts(now - DAY), expiresAt: ts(now), needsCleanup: true });
    await op("old-done", {
      status: "done",
      doneAt: ts(now - (CLEANUP_STUCK_DAYS + 1) * DAY),
      expiresAt: ts(now - CLEANUP_STUCK_DAYS * DAY),
      attempts: [{ no: 1, uid: "w", status: "winner" }, { no: 2, uid: "x", status: "reclaiming", closed: null }],
    });
    await op("old-clean", { status: "expired", expiresAt: ts(now - 30 * DAY), needsCleanup: false });
    const r = await findStuckCredentialOps(new Date(now));
    expect(r.count).toBe(2);
    expect(Object.fromEntries(r.items.map((i) => [i.opId, i.reason]))).toEqual({ "open-expired": "open_past_expiry", "old-done": "cleanup_pending" });
    expect(r.items.find((i) => i.opId === "old-done")).toMatchObject({ accountId: "acct-old-done", openAttempts: 1, status: "done" });
  });

  it("findExpiredInitialLogins lists unregistered accounts past the window or locked", async () => {
    const now = Date.now();
    await seedUnregistered("ok-1", "dept", "10.1"); // 14 days left
    await seedUnregistered("exp-1", "dept", "10.2", { initialLoginUntil: ts(now - 1000) });
    await seedUnregistered("lock-1", "chair", "10", { initialLoginFailures: 5 });
    await seedUnregistered("both-1", "dept", "10.3", { initialLoginUntil: ts(now - DAY), initialLoginFailures: 7 });
    await seedUnregistered("pend-1", "dept", "10.4", { status: "pending_approval", initialLoginUntil: ts(now - DAY) });
    await seedActiveAccount("act-1", "dept", "10.5");
    const r = await findExpiredInitialLogins(new Date(now));
    expect(r.accountIds).toEqual(["both-1", "exp-1", "lock-1"]);
    expect(Object.fromEntries(r.items.map((i) => [i.accountId, i.reason]))).toEqual({ "both-1": "locked", "exp-1": "expired", "lock-1": "locked" });
    expect(r.items.find((i) => i.accountId === "lock-1")).toMatchObject({ accountType: "chair", scopeCode: "10", failures: 5 });
    // A later "now" also catches the account whose window is still open today.
    expect((await findExpiredInitialLogins(new Date(now + 15 * DAY))).accountIds).toContain("ok-1");
  });

  it("leader_account_reset goes to admins when the committee has no active chair", async () => {
    const adminUid = await seedActiveAccount("admin", "admin", null);
    await db.doc("settings/admins").set({ active: ["admin"] });
    await seedOrg({ code: "20", chairId: "mi-chair" }, [{ code: "20.1", leaderId: "lead-m" }, { code: "20.2", leaderId: "lead-n" }]);
    await seedUnregistered("mi-chair", "chair", "20");
    await seedActiveAccount("lead-m", "dept", "20.1");
    await adminResetAccountDef.handler(staffReq({ accountId: "lead-m", reason: "담당자 교체 (연말)" }, adminUid, { totp: true }));
    expect((await lastMail("leader_account_reset")).to).toEqual([{ kind: "admins" }]);
    expect((await lastMail("leader_account_reset")).data).toEqual({ accountId: "lead-m", label: "lead-m", departmentCode: "20.1" });
    // No chair at all on the committee: still admins.
    await db.doc("committees/20").update({ chairId: null });
    await seedActiveAccount("lead-n", "dept", "20.2");
    await adminResetAccountDef.handler(staffReq({ accountId: "lead-n", reason: "담당자 교체 (연말)" }, adminUid, { totp: true }));
    const all = (await db.collection("mailEvents").where("type", "==", "leader_account_reset").get()).docs.map((d) => d.data());
    expect(all.map((m) => [m.data.accountId, m.to])).toEqual(expect.arrayContaining([["lead-n", [{ kind: "admins" }]]]));
  });

  it("a password change by an active finance/admin account leaves roles/finance and settings/admins as they were", async () => {
    const finUid = await seedActiveAccount("finance", "finance", null);
    await db.doc("roles/finance").set({ activeAccounts: 1, openWork: 2 });
    const r = await changePasswordDef.handler(staffReq({ requestId: rid(), newPassword: "a much better pass" }, finUid));
    expect(r.stage).toBe("done");
    expect((await db.doc("roles/finance").get()).data()).toEqual({ activeAccounts: 1, openWork: 2 });
    // settings/admins keeps exactly the AdminsSettings shape when revoke removes an admin.
    const adminUid = await seedActiveAccount("admin", "admin", null);
    await seedActiveAccount("admin-2", "admin", null);
    await db.doc("settings/admins").set({ active: ["admin", "admin-2"] });
    await adminResetAccountDef.handler(staffReq({ accountId: "admin-2", reason: "담당자 교체 (연말)" }, adminUid, { totp: true }));
    expect((await db.doc("settings/admins").get()).data()).toEqual({ active: ["admin"] });
  });
});
