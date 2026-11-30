import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/lib/firebase";
import { sendPaymentDef } from "../../src/payments/send";
import { normalizeCheckNumber } from "../../src/payments/common";
import { addDays, pacificDate } from "../../src/shared/time";
import { fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import { ADDR, mailEvents, newKey, seedClaim, seedFinance } from "./seed";

const send = sendPaymentDef.handler;
const today = () => pacificDate(new Date());

describe("sendPayment", () => {
  let fin: Awaited<ReturnType<typeof seedFinance>>;
  beforeEach(async () => {
    await resetEmulators();
    fin = await seedFinance(5);
  });

  const body = (claimIds: string[], over: Record<string, unknown> = {}) => ({
    idempotencyKey: newKey(),
    claimIds,
    checkNumber: "001234",
    issuedDate: today(),
    confirmedTotalCents: 12000 * claimIds.length,
    ...over,
  });

  it("bundles claims into one check with schedule, counters, events and mail", async () => {
    await seedClaim("c1");
    await seedClaim("c2");
    const res = await send(fin.req(body(["c1", "c2"], { memo: "  12월 지급 " })));
    expect(res.checkNumber).toBe("1234");
    expect(res.totalCents).toBe(24000);

    const p = (await db.doc(`payments/${res.paymentId}`).get()).data()!;
    expect(p.status).toBe("sent");
    expect(p.claimIds).toEqual(["c1", "c2"]);
    expect(p.memo).toBe("12월 지급");
    expect(p.sentOn).toBe(today());
    expect(p.reminderSchedule).toEqual({ firstOn: addDays(today(), 7), everyDays: 3 });
    expect(p.nextReminderOn).toBe(addDays(today(), 7));
    expect(p.blocksNewClaimsFrom).toBe(addDays(today(), 30));
    expect(p.sentBy).toMatchObject({ accountId: "finance", authUid: fin.uid, holderName: "김재정" });

    for (const id of ["c1", "c2"]) {
      const c = (await db.doc(`claims/${id}`).get()).data()!;
      expect(c.status).toBe("check_sent");
      expect(c.paymentId).toBe(res.paymentId);
      expect(c.assignee).toBeNull();
      const ev = await db.collection(`claims/${id}/events`).get();
      expect(ev.docs.map((d) => d.get("type"))).toEqual(["check_sent"]);
    }
    expect((await db.doc("roles/finance").get()).get("openWork")).toBe(3);
    expect((await db.doc("checkNumbers/1234").get()).data()).toMatchObject({ paymentId: res.paymentId, status: "sent" });
    const mails = await mailEvents("check_sent");
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toEqual([{ kind: "claimant", email: "hong@example.com" }]);
    expect(mails[0].paymentId).toBe(res.paymentId);
    expect(JSON.stringify(mails[0].data)).not.toContain("Main St");
  });

  it("is idempotent by request key and rejects a reused key for other claims", async () => {
    await seedClaim("c1");
    await seedClaim("c2");
    const b = body(["c1"]);
    const a1 = await send(fin.req(b));
    const a2 = await send(fin.req(b));
    expect(a2).toMatchObject({ paymentId: a1.paymentId, replayed: true });
    expect((await db.doc("roles/finance").get()).get("openWork")).toBe(4);
    await expect(send(fin.req({ ...b, claimIds: ["c2"] }))).rejects.toThrow(/idempotency_conflict/);
  });

  it("normalizes and reserves check numbers; a used number is refused", async () => {
    expect(normalizeCheckNumber(" 00-12 34 ")).toBe("1234");
    expect(normalizeCheckNumber("0000")).toBeNull();
    expect(normalizeCheckNumber("12a")).toBeNull();
    await seedClaim("c1");
    await seedClaim("c2");
    await send(fin.req(body(["c1"], { checkNumber: "0777" })));
    await expect(send(fin.req(body(["c2"], { checkNumber: "777" })))).rejects.toThrow(/check_number_used/);
    await expect(send(fin.req(body(["c2"], { checkNumber: "abc" })))).rejects.toThrow(/check_number_invalid/);
  });

  it("only one of two concurrent sends with the same check number wins", async () => {
    await seedClaim("c1");
    await seedClaim("c2");
    const r = await Promise.allSettled([
      send(fin.req(body(["c1"], { checkNumber: "500" }))),
      send(fin.req(body(["c2"], { checkNumber: "500" }))),
    ]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(String((r.find((x) => x.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/check_number_used/);
  });

  it("refuses bundles whose payee, destination or claimant email differ", async () => {
    await seedClaim("a", { delivery: "mail" });
    await seedClaim("b", { delivery: "mail", address: { ...ADDR, line1: "999 Other Ave" } });
    await seedClaim("c", { delivery: "mail", address: { ...ADDR, line1: "  123  main st " } });
    await seedClaim("d", { email: "other@example.com" });
    await seedClaim("e");
    await seedClaim("f", { payee: "SOMEONE ELSE" });
    await expect(send(fin.req(body(["a", "b"])))).rejects.toThrow(/bundle_mismatch/);
    await expect(send(fin.req(body(["d", "e"])))).rejects.toThrow(/bundle_mismatch/);
    await expect(send(fin.req(body(["e", "f"])))).rejects.toThrow(/bundle_mismatch/);
    await expect(send(fin.req(body(["a", "e"])))).rejects.toThrow(/bundle_mismatch/);
    // Same address with different spacing/case is the same destination.
    const ok = await send(fin.req(body(["a", "c"])));
    const p = (await db.doc(`payments/${ok.paymentId}`).get()).data()!;
    expect(p.payee).toMatchObject({ delivery: "mail", mailingAddress: ADDR });
  });

  it("checks the confirmed amount, claim state, limits and caller", async () => {
    await seedClaim("c1");
    await seedClaim("c2", { status: "finance_review" });
    await expect(send(fin.req(body(["c1"], { confirmedTotalCents: 11999 })))).rejects.toThrow(/amount_mismatch/);
    await expect(send(fin.req(body(["c2"])))).rejects.toThrow(/claim_not_pending/);
    await expect(send(fin.req(body(["c1", "c1"])))).rejects.toThrow(/duplicate_claim_ids/);
    const many = Array.from({ length: 21 }, (_, i) => `x${i}`);
    await expect(send(fin.req(body(many)))).rejects.toThrow(/입력값/);
    await expect(send(fin.req(body(["c1"], { issuedDate: "2026-02-30" })))).rejects.toThrow(/issued_date_invalid/);
    const deptUid = await seedActiveAccount("new-life-evangelism", "dept", "10.1");
    await expect(send(fakeRequest(body(["c1"]), staffToken(deptUid)))).rejects.toThrow(/wrong_account_type/);
    // A finance login that was retired while the request was in flight is refused inside the transaction.
    await db.doc("users/finance").update({ authUid: "someone-else" });
    await expect(send(fin.req(body(["c1"])))).rejects.toThrow(/login_not_active/);
    expect((await db.doc("claims/c1").get()).get("status")).toBe("check_pending");
  });
});
