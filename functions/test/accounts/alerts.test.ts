// Finders used by the jobs module's daily alerts (credential_op_stuck) + counter upkeep.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/mail/contract", () => ({ reexpandNoRecipientEvents: vi.fn(async () => undefined) }));

import { db, Timestamp } from "../../src/lib/firebase";
import { CLEANUP_STUCK_DAYS, findStuckCredentialOps } from "../../src/accounts/alerts";
import { changePasswordDef } from "../../src/accounts/credentialFns";
import { resetAccountsDef } from "../../src/accounts/reset";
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

  it("account_reset_pending_claims goes to admins when the committee has no processable chair", async () => {
    const adminUid = await seedActiveAccount("admin", "admin", null);
    await db.doc("settings/admins").set({ active: ["admin"] });
    await seedOrg({ code: "20", chairId: "mi-chair" }, [{ code: "20.1", leaderId: "lead-m" }, { code: "20.2", leaderId: "lead-n" }]);
    await seedUnregistered("mi-chair", "chair", "20");
    await seedActiveAccount("lead-m", "dept", "20.1");
    await resetAccountsDef.handler(staffReq({ accountIds: ["lead-m"], reason: "담당자 교체 (연말)", requestId: rid() }, adminUid, { totp: true }));
    expect((await lastMail("account_reset_pending_claims")).to).toEqual([{ kind: "admins" }]);
    expect((await lastMail("account_reset_pending_claims")).data).toEqual({ accountId: "lead-m", label: "lead-m", departmentCode: "20.1", openCount: 0 });
    // No chair at all on the committee: still admins.
    await db.doc("committees/20").update({ chairId: null });
    await seedActiveAccount("lead-n", "dept", "20.2");
    await resetAccountsDef.handler(staffReq({ accountIds: ["lead-n"], reason: "담당자 교체 (연말)", requestId: rid() }, adminUid, { totp: true }));
    const all = (await db.collection("mailEvents").where("type", "==", "account_reset_pending_claims").get()).docs.map((d) => d.data());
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
    await resetAccountsDef.handler(staffReq({ accountIds: ["admin-2"], reason: "담당자 교체 (연말)", requestId: rid() }, adminUid, { totp: true }));
    expect((await db.doc("settings/admins").get()).data()).toEqual({ active: ["admin"] });
  });
});
