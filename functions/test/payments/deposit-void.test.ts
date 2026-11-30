import { beforeEach, describe, expect, it } from "vitest";
import { db, FieldValue, Timestamp } from "../../src/lib/firebase";
import { mintClaimantLinks } from "../../src/mail/mintLinks";
import { expIn, signToken } from "../../src/lib/links";
import { sendPaymentDef } from "../../src/payments/send";
import { confirmDepositDef, financeConfirmDepositDef, getDepositInfoDef } from "../../src/payments/deposit";
import { recordVoidPhysicalStatusDef, voidPaymentDef } from "../../src/payments/void";
import { listCheckPendingClaimsDef, listPaymentsDef } from "../../src/payments/list";
import { isClaimantBlocked } from "../../src/payments/eligibility";
import { addDays, pacificDate } from "../../src/shared/time";
import { fakeRequest, resetEmulators } from "../helpers";
import { mailEvents, newKey, seedClaim, seedFinance } from "./seed";

const today = () => pacificDate(new Date());
const depositToken = (c: string, pay: string, v = 1) => signToken({ p: "deposit", exp: expIn(30), c, v, pay });
const anonReq = <T>(data: T) => fakeRequest(data, null);

describe("deposit and void", () => {
  let fin: Awaited<ReturnType<typeof seedFinance>>;
  let paymentId: string;

  async function sendCheck(ids: string[], checkNumber: string) {
    const r = await sendPaymentDef.handler(
      fin.req({ idempotencyKey: newKey(), claimIds: ids, checkNumber, issuedDate: today(), confirmedTotalCents: 12000 * ids.length }),
    );
    return r.paymentId;
  }

  beforeEach(async () => {
    await resetEmulators();
    fin = await seedFinance(2);
    await seedClaim("c1");
    await seedClaim("c2");
    paymentId = await sendCheck(["c1", "c2"], "100");
  });

  it("claimant deposit completes the whole check once; opening info changes nothing", async () => {
    const t = depositToken("c2", paymentId);
    const info = await getDepositInfoDef.handler(anonReq({ token: t }));
    expect(info).toMatchObject({ status: "sent", checkNumber: "100", totalCents: 24000 });
    expect(info.claims).toHaveLength(2);
    expect(JSON.stringify(info)).not.toContain("Main St");
    expect((await db.doc(`payments/${paymentId}`).get()).get("status")).toBe("sent");

    expect(await confirmDepositDef.handler(anonReq({ token: t }))).toEqual({ status: "deposited", alreadyDone: false });
    expect(await confirmDepositDef.handler(anonReq({ token: t }))).toEqual({ status: "deposited", alreadyDone: true });
    const p = (await db.doc(`payments/${paymentId}`).get()).data()!;
    expect(p.status).toBe("deposited");
    expect(p.nextReminderOn).toBeNull();
    expect(p.deposited.by).toBe("claimant");
    for (const id of ["c1", "c2"]) expect((await db.doc(`claims/${id}`).get()).get("status")).toBe("deposited");
    expect(await mailEvents("deposited")).toHaveLength(1);
    expect((await isClaimantBlocked("hong@example.com", addDays(today(), 40))).blocked).toBe(false);
  });

  it("rejects bad, tampered and stale-link-version tokens", async () => {
    await expect(confirmDepositDef.handler(anonReq({ token: depositToken("c1", paymentId, 2) }))).rejects.toThrow(/link_invalid/);
    await expect(confirmDepositDef.handler(anonReq({ token: depositToken("other", paymentId) }))).rejects.toThrow(/link_invalid/);
    const view = signToken({ p: "view", exp: expIn(1), c: "c1", v: 1 });
    await expect(confirmDepositDef.handler(anonReq({ token: view }))).rejects.toThrow(/link_invalid/);
  });

  it("finance proxy deposit requires a memo and a sent check", async () => {
    const fcd = financeConfirmDepositDef.handler;
    await expect(fcd(fin.req({ paymentId, memo: " 확인 " }))).rejects.toThrow(/memo_required/);
    await fcd(fin.req({ paymentId, memo: "12/15 은행 결제 확인" }));
    const p = (await db.doc(`payments/${paymentId}`).get()).data()!;
    expect(p.deposited.by).toMatchObject({ accountId: "finance", memo: "12/15 은행 결제 확인" });
    await expect(fcd(fin.req({ paymentId, memo: "12/15 은행 결제 확인" }))).rejects.toThrow(/payment_not_sent/);
    await expect(voidPaymentDef.handler(fin.req({ paymentId, reason: "분실 신고함", physicalStatus: "recovered" }))).rejects.toThrow(
      /payment_not_sent/,
    );
  });

  it("void returns claims to check_pending, kills the old link, and blocks re-send until physical status", async () => {
    const oldToken = depositToken("c1", paymentId);
    await expect(voidPaymentDef.handler(fin.req({ paymentId, reason: "짧음", physicalStatus: "pending" }))).rejects.toThrow(
      /reason_too_short/,
    );
    await voidPaymentDef.handler(fin.req({ paymentId, reason: "우편 분실", physicalStatus: "pending" }));

    const p = (await db.doc(`payments/${paymentId}`).get()).data()!;
    expect(p.status).toBe("void");
    expect(p.nextReminderOn).toBeNull();
    expect(p.void).toMatchObject({ reason: "우편 분실", physicalStatus: "pending", by: { accountId: "finance" } });
    for (const id of ["c1", "c2"]) {
      const c = (await db.doc(`claims/${id}`).get()).data()!;
      expect(c).toMatchObject({ status: "check_pending", paymentId: null, assignee: { stage: "finance", role: "finance" } });
    }
    expect((await db.doc("roles/finance").get()).get("openWork")).toBe(2);
    expect((await db.doc("checkNumbers/100").get()).get("status")).toBe("void");
    expect(await mailEvents("payment_void")).toHaveLength(1);
    expect((await db.collection("auditLogs").where("action", "==", "payment.void").get()).size).toBe(1);
    expect((await isClaimantBlocked("hong@example.com", addDays(today(), 40))).blocked).toBe(false);

    await expect(confirmDepositDef.handler(anonReq({ token: oldToken }))).rejects.toThrow(/payment_void/);

    // Pending physical status blocks a new check for these claims; the list marks them.
    const list = await listCheckPendingClaimsDef.handler(fin.req({}));
    expect(list.groups[0].claims.map((c) => c.blockedByVoid)).toEqual([["100"], ["100"]]);
    await expect(sendCheck(["c1"], "101")).rejects.toThrow(/void_physical_pending/);
    // The void check number can never be reused.
    await recordVoidPhysicalStatusDef.handler(fin.req({ paymentId, physicalStatus: "stop_payment_confirmed" }));
    await expect(sendCheck(["c1", "c2"], "100")).rejects.toThrow(/check_number_used/);
    await expect(
      recordVoidPhysicalStatusDef.handler(fin.req({ paymentId, physicalStatus: "recovered" })),
    ).rejects.toThrow(/physical_status_already_recorded/);

    const newPay = await sendCheck(["c1", "c2"], "101");
    expect(newPay).not.toBe(paymentId);
    const np = (await db.doc(`payments/${newPay}`).get()).data()!;
    expect(np.nextReminderOn).toBe(addDays(today(), 7));
    expect(np.remindersSent).toBe(0);
    // Old link still refused; it does not touch the new check.
    await expect(confirmDepositDef.handler(anonReq({ token: oldToken }))).rejects.toThrow(/payment_void/);
    expect((await db.doc(`payments/${newPay}`).get()).get("status")).toBe("sent");

    const pays = await listPaymentsDef.handler(fin.req({}));
    expect(pays.payments.map((x) => x.status).sort()).toEqual(["sent", "void"]);
  });

  it("concurrent claimant deposit and void: exactly one wins", async () => {
    const r = await Promise.allSettled([
      confirmDepositDef.handler(anonReq({ token: depositToken("c1", paymentId) })),
      voidPaymentDef.handler(fin.req({ paymentId, reason: "잘못 발행", physicalStatus: "recovered" })),
    ]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const st = (await db.doc(`payments/${paymentId}`).get()).get("status");
    const cs = (await db.doc("claims/c1").get()).get("status");
    expect([st, cs]).toEqual(st === "void" ? ["void", "check_pending"] : ["deposited", "deposited"]);
  });
});

describe("deposit token minted by the mail module", () => {
  // Same call the mail worker makes for check_sent / deposit_reminder (mail/send.ts -> mintLinks.ts).
  const mailToken = (claimId: string, claim: { round: number; linkVersion?: number; status: string }, pay: string) => {
    const url = mintClaimantLinks("https://hub.example.org", claimId, claim as any, ["deposit"], pay).deposit!;
    expect(url).toContain("/claim/deposit#t=");
    return decodeURIComponent(url.split("#t=")[1]);
  };

  beforeEach(async () => {
    await resetEmulators();
  });

  it("confirms the deposit with a link minted for any claim of the payment, and sets closedAt", async () => {
    const fin = await seedFinance(2);
    await seedClaim("m1");
    await seedClaim("m2");
    const { paymentId } = await sendPaymentDef.handler(
      fin.req({ idempotencyKey: newKey(), claimIds: ["m1", "m2"], checkNumber: "300", issuedDate: today(), confirmedTotalCents: 24000 }),
    );
    const m2 = (await db.doc("claims/m2").get()).data() as any;
    const token = mailToken("m2", m2, paymentId);
    const info = await getDepositInfoDef.handler(anonReq({ token }));
    expect(info).toMatchObject({ status: "sent", checkNumber: "300" });
    expect(await confirmDepositDef.handler(anonReq({ token }))).toEqual({ status: "deposited", alreadyDone: false });
    for (const id of ["m1", "m2"]) {
      const c = (await db.doc(`claims/${id}`).get()).data()!;
      expect(c.status).toBe("deposited");
      expect(c.closedAt).toBeInstanceOf(Timestamp);
    }
    // A link minted for the first claim works too (idempotent after completion).
    const m1 = (await db.doc("claims/m1").get()).data() as any;
    expect(await confirmDepositDef.handler(anonReq({ token: mailToken("m1", m1, paymentId) }))).toEqual({
      status: "deposited",
      alreadyDone: true,
    });
  });

  it("accepts v=0 for a claim without linkVersion, as the mail module mints it", async () => {
    const fin = await seedFinance(1);
    await seedClaim("m3");
    await db.doc("claims/m3").update({ linkVersion: FieldValue.delete() });
    const { paymentId } = await sendPaymentDef.handler(
      fin.req({ idempotencyKey: newKey(), claimIds: ["m3"], checkNumber: "301", issuedDate: today(), confirmedTotalCents: 12000 }),
    );
    const m3 = (await db.doc("claims/m3").get()).data() as any;
    expect(m3.linkVersion).toBeUndefined();
    const token = mailToken("m3", m3, paymentId);
    expect(await confirmDepositDef.handler(anonReq({ token }))).toEqual({ status: "deposited", alreadyDone: false });
  });

  it("finance proxy deposit also sets closedAt", async () => {
    const fin = await seedFinance(1);
    await seedClaim("m4");
    const { paymentId } = await sendPaymentDef.handler(
      fin.req({ idempotencyKey: newKey(), claimIds: ["m4"], checkNumber: "302", issuedDate: today(), confirmedTotalCents: 12000 }),
    );
    await financeConfirmDepositDef.handler(fin.req({ paymentId, memo: "은행 입금 확인함" }));
    const c = (await db.doc("claims/m4").get()).data()!;
    expect(c.status).toBe("deposited");
    expect(c.closedAt).toBeInstanceOf(Timestamp);
  });
});
