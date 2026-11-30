// End-to-end payments flow against the emulator, no mocks (design.md 5.7, 6.4, 6.7, 7.4).
// Claims start in check_pending (written directly, as the workflow leaves them after finance approval).
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/lib/firebase";
import { mintClaimantLinks } from "../../src/mail/mintLinks";
import { sendPaymentDef } from "../../src/payments/send";
import { confirmDepositDef } from "../../src/payments/deposit";
import { recordVoidPhysicalStatusDef, voidPaymentDef } from "../../src/payments/void";
import { listUnpaidOver30, sendDueDepositReminders } from "../../src/payments/jobs";
import { isClaimantBlocked } from "../../src/payments/eligibility";
import { addDays, pacificDate } from "../../src/shared/time";
import { fakeRequest, resetEmulators } from "../helpers";
import { mailEvents, newKey, seedClaim, seedFinance } from "./seed";

const EMAIL = "hong@example.com";
const anonReq = <T>(data: T) => fakeRequest(data, null);
const payment = async (id: string) => (await db.doc(`payments/${id}`).get()).data()!;
const claim = async (id: string) => (await db.doc(`claims/${id}`).get()).data()!;
const events = async (claimId: string, type: string) =>
  (await db.collection(`claims/${claimId}/events`).where("type", "==", type).get()).size;

/** Deposit token exactly as the mail worker mints it for check_sent / deposit_reminder. */
async function mailDepositToken(claimId: string, paymentId: string) {
  const c = (await claim(claimId)) as any;
  const url = mintClaimantLinks("https://hub.example.org", claimId, c, ["deposit"], paymentId).deposit!;
  return decodeURIComponent(url.split("#t=")[1]);
}

describe("payments integration", () => {
  let fin: Awaited<ReturnType<typeof seedFinance>>;
  let D: string;

  async function send(ids: string[], checkNumber: string, total = 12000 * ids.length) {
    const r = await sendPaymentDef.handler(
      fin.req({ idempotencyKey: newKey(), claimIds: ids, checkNumber, issuedDate: D, confirmedTotalCents: total }),
    );
    return r.paymentId;
  }

  beforeEach(async () => {
    await resetEmulators();
    fin = await seedFinance(3);
    D = pacificDate(new Date());
  });

  it("send → reminders D+7, D+10 → block at D+30 → deposit lifts the block", async () => {
    await seedClaim("a1");
    await seedClaim("a2");
    const pay = await send(["a1", "a2"], "0500");
    let p = await payment(pay);
    expect(p).toMatchObject({
      status: "sent",
      checkNumber: "500",
      sentOn: D,
      claimNos: [(await claim("a1")).claimNo, (await claim("a2")).claimNo],
      nextReminderOn: addDays(D, 7),
      blocksNewClaimsFrom: addDays(D, 30),
      remindersSent: 0,
    });
    expect((await db.doc("roles/finance").get()).get("openWork")).toBe(1);
    for (const id of ["a1", "a2"]) expect(await claim(id)).toMatchObject({ status: "check_sent", paymentId: pay });
    expect(await mailEvents("check_sent")).toHaveLength(1);

    // D+6: nothing due.
    expect((await sendDueDepositReminders(addDays(D, 6))).sent).toBe(0);

    // D+7: first reminder; a second run the same day sends nothing.
    expect(await sendDueDepositReminders(addDays(D, 7))).toEqual({ sent: 1, paymentIds: [pay] });
    expect((await sendDueDepositReminders(addDays(D, 7))).sent).toBe(0);
    p = await payment(pay);
    expect(p).toMatchObject({ remindersSent: 1, lastReminderOn: addDays(D, 7), nextReminderOn: addDays(D, 10) });
    expect((await db.doc(`mailEvents/deposit_reminder:${pay}:1`).get()).get("dedupeKey")).toBe(`deposit_reminder:${pay}:1`);

    // D+8, D+9: not due.
    expect((await sendDueDepositReminders(addDays(D, 9))).sent).toBe(0);

    // D+10: second reminder with its own dedupe key.
    expect((await sendDueDepositReminders(addDays(D, 10))).sent).toBe(1);
    expect((await sendDueDepositReminders(addDays(D, 10))).sent).toBe(0);
    p = await payment(pay);
    expect(p).toMatchObject({ remindersSent: 2, lastReminderOn: addDays(D, 10), nextReminderOn: addDays(D, 13) });
    const reminders = await mailEvents("deposit_reminder");
    expect(reminders.map((m) => m.id).sort()).toEqual([`deposit_reminder:${pay}:1`, `deposit_reminder:${pay}:2`]);
    expect(reminders.find((m) => m.id.endsWith(":2")).data.reminderNo).toBe(2);
    for (const id of ["a1", "a2"]) expect(await events(id, "deposit_reminder")).toBe(2);

    // Block from D+30, not before; also inside a transaction (as submitClaim uses it).
    expect((await isClaimantBlocked(EMAIL, addDays(D, 29))).blocked).toBe(false);
    expect(await isClaimantBlocked(EMAIL, addDays(D, 30))).toEqual({ blocked: true, paymentIds: [pay] });
    expect(await isClaimantBlocked(" Hong@Example.com ", addDays(D, 31))).toEqual({ blocked: true, paymentIds: [pay] });
    const inTx = await db.runTransaction((tx) => isClaimantBlocked(EMAIL, addDays(D, 30), tx));
    expect(inTx.blocked).toBe(true);
    expect((await isClaimantBlocked("other@example.com", addDays(D, 30))).blocked).toBe(false);
    expect((await listUnpaidOver30(addDays(D, 30))).map((x) => x.paymentId)).toEqual([pay]);

    // Claimant deposits through the mailed link (minted for the second claim): block lifts.
    const r = await confirmDepositDef.handler(anonReq({ token: await mailDepositToken("a2", pay) }));
    expect(r).toEqual({ status: "deposited", alreadyDone: false });
    expect((await isClaimantBlocked(EMAIL, addDays(D, 30))).blocked).toBe(false);
    expect(await listUnpaidOver30(addDays(D, 30))).toEqual([]);
    p = await payment(pay);
    expect(p).toMatchObject({ status: "deposited", nextReminderOn: null, deposited: { by: "claimant" } });
    for (const id of ["a1", "a2"]) {
      const c = await claim(id);
      expect(c.status).toBe("deposited");
      expect(c.closedAt).toBeTruthy();
      expect(await events(id, "deposited")).toBe(1);
    }
    expect((await db.doc("checkNumbers/500").get()).get("status")).toBe("deposited");
    expect(await mailEvents("deposited")).toHaveLength(1);
    // No more reminders after deposit.
    expect((await sendDueDepositReminders(addDays(D, 13))).sent).toBe(0);
  });

  it("void with pending physical status → resend refused → record status → resend and deposit", async () => {
    await seedClaim("v1");
    const pay1 = await send(["v1"], "700");
    const oldToken = await mailDepositToken("v1", pay1);
    await sendDueDepositReminders(addDays(D, 7));
    expect((await isClaimantBlocked(EMAIL, addDays(D, 30))).blocked).toBe(true);

    await voidPaymentDef.handler(fin.req({ paymentId: pay1, reason: "우편 분실 신고", physicalStatus: "pending" }));
    let p1 = await payment(pay1);
    expect(p1).toMatchObject({ status: "void", nextReminderOn: null, void: { physicalStatus: "pending", reason: "우편 분실 신고" } });
    expect(await claim("v1")).toMatchObject({ status: "check_pending", paymentId: null, assignee: { stage: "finance" } });
    expect((await db.doc("roles/finance").get()).get("openWork")).toBe(3);
    expect(await events("v1", "payment_void")).toBe(1);
    expect(await mailEvents("payment_void")).toHaveLength(1);
    // Void stops reminders and the block.
    expect((await isClaimantBlocked(EMAIL, addDays(D, 30))).blocked).toBe(false);
    expect((await sendDueDepositReminders(addDays(D, 10))).sent).toBe(0);
    await expect(confirmDepositDef.handler(anonReq({ token: oldToken }))).rejects.toThrow(/payment_void/);

    // Physical status pending: no new check for this claim.
    await expect(send(["v1"], "701")).rejects.toThrow(/void_physical_pending/);
    await recordVoidPhysicalStatusDef.handler(fin.req({ paymentId: pay1, physicalStatus: "recovered", memo: "봉투 회수" }));
    p1 = await payment(pay1);
    expect(p1.void).toMatchObject({ physicalStatus: "recovered", physicalMemo: "봉투 회수", physicalRecordedBy: { accountId: "finance" } });
    expect(p1.void.physicalRecordedAt).toBeTruthy();
    // The void number stays used.
    await expect(send(["v1"], "700")).rejects.toThrow(/check_number_used/);

    const pay2 = await send(["v1"], "701");
    const p2 = await payment(pay2);
    expect(p2).toMatchObject({ status: "sent", checkNumber: "701", nextReminderOn: addDays(D, 7), remindersSent: 0 });
    expect((await db.doc("roles/finance").get()).get("openWork")).toBe(2);
    expect(await claim("v1")).toMatchObject({ status: "check_sent", paymentId: pay2 });
    // Fresh schedule: new reminder key namespace, old link still refused.
    expect((await sendDueDepositReminders(addDays(D, 7))).paymentIds).toEqual([pay2]);
    expect((await db.doc(`mailEvents/deposit_reminder:${pay2}:1`).get()).exists).toBe(true);
    await expect(confirmDepositDef.handler(anonReq({ token: oldToken }))).rejects.toThrow(/payment_void/);
    expect((await isClaimantBlocked(EMAIL, addDays(D, 30))).paymentIds).toEqual([pay2]);

    const r = await confirmDepositDef.handler(anonReq({ token: await mailDepositToken("v1", pay2) }));
    expect(r.alreadyDone).toBe(false);
    expect((await isClaimantBlocked(EMAIL, addDays(D, 30))).blocked).toBe(false);
    expect((await claim("v1")).status).toBe("deposited");
    expect((await payment(pay1)).status).toBe("void");
  });
});
