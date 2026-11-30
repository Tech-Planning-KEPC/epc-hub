import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { isClaimantBlocked } from "../../src/payments/eligibility";
import { listUnpaidOver30, nextReminderAfter, sendDueDepositReminders } from "../../src/payments/jobs";
import { exportCsvDef, guardCell } from "../../src/payments/csv";
import { sendPaymentDef } from "../../src/payments/send";
import { addDays, pacificDate } from "../../src/shared/time";
import { fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import { mailEvents, newKey, seedClaim, seedFinance } from "./seed";

async function seedPayment(id: string, o: { email?: string; sentOn: string; status?: string; next?: string | null; reminders?: number }) {
  await seedClaim(`claim-${id}`, { email: o.email, status: "check_sent" });
  await db.doc(`payments/${id}`).set({
    checkNumber: id.replace(/\D/g, "") || "1",
    status: o.status ?? "sent",
    claimIds: [`claim-${id}`],
    claimNos: ["2026-0001"],
    payee: { nameEn: "GILDONG HONG", delivery: "pickup", mailingAddress: null },
    claimantEmailKey: (o.email ?? "hong@example.com").toLowerCase(),
    totalCents: 12000,
    issuedDate: o.sentOn,
    sentOn: o.sentOn,
    sentAt: Timestamp.now(),
    reminderSchedule: { firstOn: addDays(o.sentOn, 7), everyDays: 3 },
    nextReminderOn: o.next === undefined ? addDays(o.sentOn, 7) : o.next,
    remindersSent: o.reminders ?? 0,
    blocksNewClaimsFrom: addDays(o.sentOn, 30),
    deposited: null,
    void: null,
  });
}

describe("deposit reminders, block and weekly list", () => {
  beforeEach(resetEmulators);

  it("uses Pacific calendar days across DST and keeps the D+7+3k grid", () => {
    // 2027-03-14 is the spring-forward day; calendar arithmetic is unaffected.
    expect(addDays("2027-03-10", 7)).toBe("2027-03-17");
    expect(addDays("2026-10-30", 30)).toBe("2026-11-29");
    expect(nextReminderAfter("2026-12-10", 3, "2026-12-10")).toBe("2026-12-13");
    // Job missed for days: one reminder, next stays on the grid after today.
    expect(nextReminderAfter("2026-12-10", 3, "2026-12-15")).toBe("2026-12-16");
    // Pacific date boundary: 07:30 UTC on Dec 1 is still Nov 30 in Pacific time.
    expect(pacificDate(new Date("2026-12-01T07:30:00Z"))).toBe("2026-11-30");
    expect(pacificDate(new Date("2026-12-01T08:30:00Z"))).toBe("2026-12-01");
  });

  it("sends due reminders once per round, catches up, and skips finished payments", async () => {
    const today = "2026-12-20";
    await seedPayment("pay1", { sentOn: "2026-12-13" }); // due today (D+7)
    await seedPayment("pay2", { sentOn: "2026-12-01", next: "2026-12-17", reminders: 2 }); // overdue, missed run
    await seedPayment("pay3", { sentOn: "2026-12-15" }); // not yet due
    await seedPayment("pay4", { sentOn: "2026-12-01", status: "deposited", next: null });

    const r1 = await sendDueDepositReminders(today);
    expect(r1.paymentIds.sort()).toEqual(["pay1", "pay2"]);
    const r2 = await sendDueDepositReminders(today);
    expect(r2.sent).toBe(0);

    const ev = await mailEvents("deposit_reminder");
    expect(ev.map((e) => e.id).sort()).toEqual(["deposit_reminder:pay1:1", "deposit_reminder:pay2:3"]);
    expect(ev.find((e) => e.id === "deposit_reminder:pay2:3").data.reminderNo).toBe(3);
    const p1 = (await db.doc("payments/pay1").get()).data()!;
    expect(p1).toMatchObject({ remindersSent: 1, nextReminderOn: "2026-12-23" });
    expect((await db.doc("payments/pay2").get()).get("nextReminderOn")).toBe("2026-12-23");
    const claimEv = await db.collection("claims/claim-pay1/events").get();
    expect(claimEv.docs.map((d) => d.get("type"))).toEqual(["deposit_reminder"]);
  });

  it("blocks from D+30 00:00 PT and stays blocked while any overdue sent check remains", async () => {
    await seedPayment("pay1", { sentOn: "2026-10-01" }); // blocks from 10-31
    await seedPayment("pay2", { sentOn: "2026-10-05" }); // blocks from 11-04
    await seedPayment("pay3", { sentOn: "2026-10-01", email: "other@example.com" });
    expect(await isClaimantBlocked("hong@example.com", "2026-10-30")).toEqual({ blocked: false, paymentIds: [] });
    expect(await isClaimantBlocked(" Hong@Example.com ", "2026-10-31")).toEqual({ blocked: true, paymentIds: ["pay1"] });
    expect((await isClaimantBlocked("hong@example.com", "2026-11-10")).paymentIds).toEqual(["pay1", "pay2"]);
    await db.doc("payments/pay1").update({ status: "deposited" });
    const inTx = await db.runTransaction((tx) => isClaimantBlocked("hong@example.com", "2026-11-10", tx));
    expect(inTx).toEqual({ blocked: true, paymentIds: ["pay2"] });
    await db.doc("payments/pay2").update({ status: "void" });
    expect((await isClaimantBlocked("hong@example.com", "2026-11-10")).blocked).toBe(false);

    const weekly = await listUnpaidOver30("2026-11-10");
    expect(weekly.map((w) => w.paymentId)).toEqual(["pay3"]);
  });
});

describe("exportCsv", () => {
  beforeEach(resetEmulators);

  it("guards formula injection", () => {
    expect(guardCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(guardCell("+1")).toBe("'+1");
    expect(guardCell("-x")).toBe("'-x");
    expect(guardCell("@a")).toBe("'@a");
    expect(guardCell("\tz")).toBe("'\tz");
    expect(guardCell("Costco")).toBe("Costco");
  });

  it("exports the month by Pacific send date, one row per allocation, excluding void; audits; needs re-auth", async () => {
    const fin = await seedFinance(5);
    await seedClaim("c1", { totalCents: 5000 });
    await seedClaim("c2", { totalCents: 7000 });
    const today = pacificDate(new Date());
    const send = (ids: string[], n: string, cents: number) =>
      sendPaymentDef.handler(
        fin.req({ idempotencyKey: newKey(), claimIds: ids, checkNumber: n, issuedDate: today, confirmedTotalCents: cents }),
      );
    await send(["c1"], "11", 5000);
    const voided = await send(["c2"], "12", 7000);
    await db.doc(`payments/${voided.paymentId}`).update({ status: "void" });

    const month = today.slice(0, 7);
    const res = await exportCsvDef.handler(fin.req({ kind: "monthly", month }));
    expect(res.content.startsWith("﻿")).toBe(true);
    expect(res.rows).toBe(2);
    const lines = res.content.slice(1).trim().split("\r\n");
    expect(lines).toHaveLength(1 + 2 + 2);
    expect(lines[0]).toContain('"줄 금액","청구 합계","수표 금액"');
    expect(lines[1]).toContain("줄 금액");
    expect(lines[3]).toContain(`"'=Costco"`);
    expect(lines[3]).toContain('"49.00","50.00","50.00"');
    expect(lines[4]).toContain(`"'+인쇄"`);
    expect(lines[4]).toContain('"1.00","50.00","50.00"');
    expect(res.content).not.toContain('"12"');

    const other = await exportCsvDef.handler(fin.req({ kind: "monthly", month: "2001-01" }));
    expect(other.rows).toBe(0);

    await seedClaim("c3", { status: "rejected" });
    await seedClaim("c4", { status: "deposited" });
    const open = await exportCsvDef.handler(fin.req({ kind: "open" }));
    expect(open.content).toContain("반려 (청구자 수정 대기)");
    expect(open.content).not.toContain(`"${(await db.doc("claims/c4").get()).get("claimNo")}"`);

    const audits = await db.collection("auditLogs").where("action", "==", "csv.export").get();
    expect(audits.size).toBe(3);

    await expect(
      exportCsvDef.handler(fin.req({ kind: "open" }, { authTimeSec: Math.floor(Date.now() / 1000) - 600 })),
    ).rejects.toThrow(/reauth_required/);
    const deptUid = await seedActiveAccount("new-life-evangelism", "dept", "10.1");
    await expect(exportCsvDef.handler(fakeRequest({ kind: "open" }, staffToken(deptUid)))).rejects.toThrow(/wrong_account_type/);
  });
});
