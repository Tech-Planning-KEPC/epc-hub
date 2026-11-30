// Design 6.8 예외 요청과 재정부 확인: member pages with signed cursor (restart when version changes), snapshot
// only after the last page, confirmNotDuplicate against the current state, scan acknowledgement, the finance
// approval gate (checkFinanceApprovable), aliases, and permission denials.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import { duplicatesHandlers as H } from "../../src/duplicates/handlers";
import { checkFinanceApprovable } from "../../src/duplicates/reserve";
import type { Claim } from "../../src/shared/types";
import { submit, release, type R } from "./fixtures";

const D = "2026-11-15";
const EXC = "같은 날 두 번 결제한 다른 거래입니다";
const rc = (id: string, merchant: string | null, f: string, extra: Partial<R> = {}): R => ({
  receiptId: id, date: D, amount: 12000, merchant, files: [{ fileId: f, sha: `sha-${f}` }], ...extra,
});

/** Stable reason code of a rejected callable. */
const reason = (p: Promise<unknown>) => p.then(() => "resolved", (e: any) => e?.details?.reason ?? e?.message);

let fin: ReturnType<typeof staffToken>;
let fin2: ReturnType<typeof staffToken>;
let dept: ReturnType<typeof staffToken>;

async function seedAccounts() {
  fin = staffToken(await seedActiveAccount("finance", "finance", null, { holderName: "김재정" }));
  fin2 = staffToken(await seedActiveAccount("finance-2", "finance", null));
  dept = staffToken(await seedActiveAccount("new-life-evangelism", "dept", "10.1"));
}

const get = (data: any, who = fin) => H.getDuplicateCandidates(fakeRequest(data, who)) as Promise<any>;
async function readAllPages(claimId: string, receiptId: string, who = fin) {
  let page = await get({ claimId, receiptId }, who);
  const ids = [...page.members.map((m: any) => m.claimId)];
  while (page.nextCursor) {
    page = await get({ claimId, receiptId, cursor: page.nextCursor }, who);
    ids.push(...page.members.map((m: any) => m.claimId));
  }
  return { last: page, ids };
}
async function approvable(claimId: string) {
  return db.runTransaction(async (tx) => {
    const claim = (await tx.get(db.doc(`claims/${claimId}`))).data() as Claim;
    return checkFinanceApprovable(tx, { claimId, claim });
  });
}

describe("finance duplicate review", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedAccounts();
    expect((await submit("A", [rc("r1", "Costco", "fa")])).ok).toBe(true);
    for (let i = 0; i < 11; i++) expect((await submit(`C${String(i).padStart(2, "0")}`, [rc("r1", "Costco #9", `fc${i}`, { exception: EXC })])).ok).toBe(true);
    expect((await submit("B", [rc("r1", "Costco", "fb", { exception: EXC }), rc("r2", "Safeway", "fb2", { amount: 500 })])).ok).toBe(true);
  });

  it("lists all members in pages; snapshot only on the last page; confirm then approval gate passes", async () => {
    const ov = await get({ claimId: "B" });
    expect(ov.receipts.map((r: any) => [r.receiptId, r.memberCount, r.exceptionReason])).toEqual([["r1", 12, EXC], ["r2", 0, null]]);
    expect(await approvable("B")).toEqual({ ok: false, reason: "duplicate_unconfirmed" });

    const p1 = await get({ claimId: "B", receiptId: "r1" });
    expect(p1).toMatchObject({ pageNo: 1, totalPages: 2, memberCount: 12, snapshot: null });
    expect(p1.members).toHaveLength(10);
    expect(p1.members.map((m: any) => m.claimId)).not.toContain("B");
    const { last, ids } = await readAllPages("B", "r1");
    expect(ids.sort()).toEqual(["A", ...Array.from({ length: 11 }, (_, i) => `C${String(i).padStart(2, "0")}`)].sort());
    expect(last.snapshot).toBeTruthy();
    expect(last.members[0]).toHaveProperty("merchant");

    // another finance account cannot use this snapshot
    expect(await reason(H.confirmNotDuplicate(fakeRequest({ claimId: "B", snapshot: last.snapshot }, fin2)))).toBe("snapshot_invalid");
    await expect(H.confirmNotDuplicate(fakeRequest({ claimId: "B", snapshot: last.snapshot, memo: "영수증 번호 대조" }, fin))).resolves.toMatchObject({ ok: true });
    expect(await approvable("B")).toEqual({ ok: true });
    const rec = (await db.doc("claims/B/finance/duplicateReview").get()).data()!.confirmations["1"].r1;
    expect(rec).toMatchObject({ round: 1, receiptId: "r1", memberCount: 12, fileIds: ["fb"], fileHashes: ["sha-fb"] });
    expect(rec.by).toMatchObject({ accountId: "finance", holderName: "김재정" });
    expect(rec).not.toHaveProperty("memberIds");
    expect((await get({ claimId: "B" })).receipts[0].confirmation.status).toBe("valid");

    // a new member with the same date+amount invalidates the confirmation (version changed)
    expect((await submit("Z", [rc("r1", null, "fz", { exception: EXC })])).ok).toBe(true);
    expect(await approvable("B")).toEqual({ ok: false, reason: "duplicate_changed" });
    expect(await reason(H.confirmNotDuplicate(fakeRequest({ claimId: "B", snapshot: last.snapshot }, fin)))).toBe("candidates_changed");
    expect((await get({ claimId: "B" })).receipts[0].confirmation.status).toBe("stale");
    // a member leaving also changes it; after re-reading all pages confirm works again
    await release("Z");
    expect(await approvable("B")).toEqual({ ok: false, reason: "duplicate_changed" });
    const again = await readAllPages("B", "r1");
    await H.confirmNotDuplicate(fakeRequest({ claimId: "B", snapshot: again.last.snapshot }, fin));
    expect(await approvable("B")).toEqual({ ok: true });

    // a new round (resubmit) needs a new confirmation
    await db.doc("claims/B").update({ round: 2, duplicateScan: { round: 2, status: "done", at: Timestamp.now() } });
    expect(await approvable("B")).toEqual({ ok: false, reason: "duplicate_unconfirmed" });
  });

  it("restarts from the first page when the version changes between pages", async () => {
    const p1 = await get({ claimId: "B", receiptId: "r1" });
    expect((await submit("Y", [rc("r1", "Costco", "fy", { exception: EXC })])).ok).toBe(true);
    const p2 = await get({ claimId: "B", receiptId: "r1", cursor: p1.nextCursor });
    expect(p2).toMatchObject({ restarted: true, pageNo: 1, memberCount: 13 });
    // tampered cursor
    expect(await reason(get({ claimId: "B", receiptId: "r1", cursor: p1.nextCursor + "x" }))).toBe("cursor_invalid");
    // cursor bound to the finance account
    expect(await reason(get({ claimId: "B", receiptId: "r1", cursor: p2.nextCursor }, fin2))).toBe("cursor_invalid");
  });

  it("scan gate: pending blocks; partial/failed needs acknowledgement with a 10+ char memo", async () => {
    const { last } = await readAllPages("B", "r1");
    await H.confirmNotDuplicate(fakeRequest({ claimId: "B", snapshot: last.snapshot }, fin));
    await db.doc("claims/B").update({ duplicateScan: { round: 1, status: "pending", at: Timestamp.now() } });
    expect(await approvable("B")).toEqual({ ok: false, reason: "scan_pending" });
    expect(await reason(H.acknowledgeScanResult(fakeRequest({ claimId: "B", round: 1, memo: "확인했습니다 메모 충분" }, fin)))).toBe("scan_not_ackable");
    await db.doc("claims/B").update({ duplicateScan: { round: 1, status: "partial", at: Timestamp.now() } });
    expect(await approvable("B")).toEqual({ ok: false, reason: "scan_unacknowledged" });
    expect(await reason(H.acknowledgeScanResult(fakeRequest({ claimId: "B", round: 1, memo: "짧음" }, fin)))).toBe("invalid_input");
    expect(await reason(H.acknowledgeScanResult(fakeRequest({ claimId: "B", round: 2, memo: "확인했습니다 메모 충분" }, fin)))).toBe("round_changed");
    await H.acknowledgeScanResult(fakeRequest({ claimId: "B", round: 1, memo: "부분 결과 원본 대조 완료" }, fin));
    expect(await approvable("B")).toEqual({ ok: true });
    const audit = await db.collection("auditLogs").where("action", "==", "duplicate.acknowledgeScanResult").get();
    expect(audit.size).toBe(1);
    // a claim without exception receipts only needs the scan gate
    expect(await approvable("A")).toEqual({ ok: true });
  });

  it("only finance can use the comparison screen and confirmation", async () => {
    expect(await reason(get({ claimId: "B" }, dept))).toBe("wrong_account_type");
    const { last } = await readAllPages("B", "r1");
    expect(await reason(H.confirmNotDuplicate(fakeRequest({ claimId: "B", snapshot: last.snapshot }, dept)))).toBe("wrong_account_type");
    // a stopped finance login is refused inside the transaction
    await db.doc("users/finance").update({ status: "disabled" });
    expect(await reason(H.confirmNotDuplicate(fakeRequest({ claimId: "B", snapshot: last.snapshot }, fin)))).toBe("login_not_active");
    // receipts without an exception request are not confirmed
  });
});

describe("near-info candidates and merchant aliases", () => {
  beforeAll(async () => {
    await resetEmulators();
    await seedAccounts();
    await submit("B", [rc("r1", "Costco", "fb")]);
    await submit("N1", [rc("r1", "Costco", "n1", { date: "2026-11-16", amount: 12050 })]); // ±1 day, ±$1, same merchant
    await submit("N2", [rc("r1", "Costco Wholesale", "n2")]); // same date+amount, other name (alias later)
    await submit("N3", [rc("r1", "Bakery", "n3", { date: "2026-11-14" })]); // near date, unrelated store
    await submit("N4", [rc("r1", "Target", "n4", { amount: 20000 })]); // far amount
  });

  it("finds near candidates with reasons and labels alias stores", async () => {
    let ov = await get({ claimId: "B" });
    const near = () => Object.fromEntries(ov.receipts[0].nearCandidates.map((c: any) => [c.claimId, c.reasons]));
    expect(near()).toEqual({ N1: ["date_near", "amount_near", "same_merchant"], N2: ["diff_merchant"] });

    expect(await reason(H.upsertMerchantAlias(fakeRequest({ label: "Costco", names: ["Costco", "costco #3"] }, fin)))).toBe("alias_needs_two");
    const { id } = await H.upsertMerchantAlias(fakeRequest({ label: "Costco", names: ["Costco", "Costco Wholesale"] }, fin));
    expect(await reason(H.upsertMerchantAlias(fakeRequest({ label: "Other", names: ["COSTCO INC", "Price Club"] }, fin)))).toBe("alias_key_taken");
    expect(await reason(H.upsertMerchantAlias(fakeRequest({ label: "x", names: ["a", "b"] }, dept)))).toBe("wrong_account_type");
    ov = await get({ claimId: "B" });
    expect(near().N2).toEqual(["alias"]);

    const list = await H.listMerchantAliases(fakeRequest({}, fin));
    expect(list.items).toEqual([expect.objectContaining({ id, label: "Costco", names: ["Costco", "Costco Wholesale"] })]);
    await H.upsertMerchantAlias(fakeRequest({ id, label: "Costco", names: ["Costco", "Costco Wholesale", "Price Club"] }, fin));
    expect((await H.listMerchantAliases(fakeRequest({}, fin))).items[0].names).toHaveLength(3);
    await H.deleteMerchantAlias(fakeRequest({ id }, fin));
    expect((await H.listMerchantAliases(fakeRequest({}, fin))).items).toEqual([]);
    expect((await db.collection("auditLogs").where("action", "in", ["merchantAlias.upsert", "merchantAlias.delete"]).get()).size).toBe(3);
  });
});
