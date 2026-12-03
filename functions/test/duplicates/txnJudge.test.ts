// 1.17 ② 보조 판정 (design 6.8 "② 보조 판정", Q56, 29차·30차): pair rule table, card aggregation, the judgment inside
// the reservation transaction (modes, candidate completeness, budgets, own-claim exclusion, same-claim pairs, [상호 없음],
// restore), the 6.10 drafting rule, and that no value or HMAC leaves into conflicts or records.
import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { resetEmulators } from "../helpers";
import { merchantCountKey, metaKeyOf } from "../../src/duplicates/keys";
import { normalizeMerchant } from "../../src/shared/merchant";
import { prepareReservations } from "../../src/duplicates/reserve";
import { aggregateCard, judgePair, usableTxn, type CardPair, type MemberTxn } from "../../src/duplicates/txnJudge";
import { applyTxnToOwn } from "../../src/duplicates/ownCheck";
import { TXN_KEY_VERSION, type TxnIdType, type TxnMode } from "../../src/lib/txnMatch";
import { release, toReservation, type R } from "./fixtures";

const D = "2026-11-15";
const K = metaKeyOf(D, 12000);

/** Fake HMAC values (recognizable: "H~" prefix) so the tests can prove none of them leaks. */
const ev = (ids: Partial<Record<TxnIdType, string>>, time: string | null, card: string | null = null): MemberTxn => ({
  v: "txn-v1",
  keyVersion: TXN_KEY_VERSION,
  norm: "txn-norm-v1",
  ids: Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, `H~${k}~${v}`])),
  time: time ? `H~time~${time}` : null,
  card: card ? `H~card~${card}` : null,
});
const P = { sameMerchant: true, allowedTypes: ["approval"] as TxnIdType[] };

const rc = (id: string, merchant: string | null, files: string[], extra: Partial<R> = {}): R => ({
  receiptId: id,
  date: D,
  amount: 12000,
  merchant,
  files: files.map((f) => ({ fileId: f, sha: `sha-${f}` })),
  ...extra,
});
const kinds = (r: { conflicts: { receiptId: string; kind: string; sameReceipt?: true }[] }) =>
  r.conflicts.map((c) => `${c.receiptId}:${c.kind}${c.sameReceipt ? ":same" : ""}`).sort();

async function reserveT(
  claimId: string,
  receipts: R[],
  t: { mode: TxnMode; types?: TxnIdType[] },
  evidence: Record<string, MemberTxn | null>,
  o: { mode?: "submit" | "resubmit" | "restore"; round?: number } = {},
) {
  return db.runTransaction(async (tx) => {
    const prep = await prepareReservations(tx, {
      claimId,
      round: o.round ?? 1,
      receipts: receipts.map(toReservation),
      mode: o.mode ?? "submit",
      txn: { ctx: { settings: { mode: t.mode, types: t.types ?? [], scope: null }, mode: t.mode }, evidence: new Map(Object.entries(evidence)) },
    });
    if (prep.ok) prep.commit(tx);
    return prep;
  });
}

const memberOf = async (claimId: string, rid = "r1", key = K) => (await db.doc(`receiptMetaKeys/${key}/members/${claimId}_${rid}`).get()).data()!;
const reviewOf = async (claimId: string) => (await db.doc(`claims/${claimId}/finance/duplicateReview`).get()).data();

/** Write a summary + active members directly (large candidate sets). */
async function seedKey(amount: number, members: { claimId: string; merchant: string | null; txn?: MemberTxn | null }[], o: { overflow?: boolean; countsExtra?: number } = {}) {
  const key = metaKeyOf(D, amount);
  const counts: Record<string, number> = {};
  const b = db.batch();
  for (const m of members) {
    const mk = merchantCountKey(m.merchant === null ? null : normalizeMerchant(m.merchant));
    counts[mk] = (counts[mk] ?? 0) + 1;
    b.set(db.doc(`receiptMetaKeys/${key}/members/${m.claimId}_r1`), {
      kind: "meta",
      claimId: m.claimId,
      receiptId: "r1",
      receiptDate: D,
      amountCents: amount,
      merchantNorm: m.merchant === null ? "NONE" : normalizeMerchant(m.merchant),
      merchantKey: mk,
      status: "active",
      exception: false,
      round: 1,
      fileIds: [`f-${m.claimId}`],
      txn: m.txn ?? null,
      registeredAt: Timestamp.now(),
      releasedAt: null,
    });
  }
  if (o.countsExtra) {
    const mk = merchantCountKey("costco");
    counts[mk] = (counts[mk] ?? 0) + o.countsExtra;
  }
  b.set(db.doc(`receiptMetaKeys/${key}`), {
    activeCount: members.length + (o.countsExtra ?? 0),
    merchantCounts: o.overflow ? {} : counts,
    version: 7,
    overflow: !!o.overflow,
  });
  await b.commit();
  return key;
}

describe("pair rule (txn-rule-v1)", () => {
  const a = ev({ approval: "111", reference: "R1" }, "10:00", "1234");
  it("high: same merchant, every common id equal, time equal, card equal when both present", () => {
    expect(judgePair(a, ev({ approval: "111" }, "10:00", "1234"), P).result).toBe("high");
    expect(judgePair(a, ev({ approval: "111" }, "10:00"), P).result).toBe("high"); // card on one side only
    expect(judgePair(a, ev({ approval: "111" }, "10:00", "9999"), P).result).toBe("possible"); // card differs
    expect(judgePair(a, ev({ approval: "111" }, "10:00"), { ...P, sameMerchant: false }).result).toBe("possible"); // [상호 없음] path
  });
  it("low: every common id differs and payment times differ; same card allowed; lowAllowed by txnMatchTypes", () => {
    const r = judgePair(a, ev({ approval: "222" }, "11:00", "1234"), P);
    expect(r).toEqual({ result: "low", lowAllowed: true });
    expect(judgePair(a, ev({ reference: "R2" }, "11:00"), P)).toEqual({ result: "low", lowAllowed: false }); // reference not allowed
    expect(judgePair(a, ev({ approval: "222" }, "11:00"), { ...P, sameMerchant: false }).result).toBe("low");
  });
  it("conflict (same type equal, another type different) is possible, never high or low", () => {
    expect(judgePair(a, ev({ approval: "111", reference: "R9" }, "10:00"), P).result).toBe("possible");
    expect(judgePair(a, ev({ approval: "999", reference: "R1" }, "11:00"), P).result).toBe("possible");
  });
  it("partial signals are possible: ids only, time only, no common type", () => {
    expect(judgePair(a, ev({ approval: "111" }, "12:00"), P).result).toBe("possible"); // ids same, time differs
    expect(judgePair(a, ev({ approval: "222" }, "10:00"), P).result).toBe("possible"); // ids differ, time same
    expect(judgePair(a, ev({ approval: "222" }, null), P).result).toBe("possible"); // time unknown
    expect(judgePair(a, ev({ invoice: "I1" }, "11:00"), P).result).toBe("possible"); // only different types
  });
  it("unknown: missing evidence or other key/normalization version", () => {
    expect(judgePair(a, null, P).result).toBe("unknown");
    expect(judgePair(null, a, P).result).toBe("unknown");
    expect(judgePair(a, { ...ev({ approval: "222" }, "11:00"), keyVersion: TXN_KEY_VERSION + 1 }, P).result).toBe("unknown");
    expect(usableTxn({ ...a, norm: "txn-norm-v0" as any })).toBeNull();
    expect(usableTxn({ ...a, keyVersion: 99 })).toBeNull();
  });
});

describe("card aggregation (모든 후보가 낮아야 통과)", () => {
  const p = (result: CardPair["result"], o: Partial<CardPair> = {}): CardPair => ({ ref: { claimId: "x", receiptId: "r" }, result, lowAllowed: true, none: false, ...o });
  const base = { mode: "on" as TxnMode, hasEvidence: true, noMerchant: false, complete: true };
  it("any high wins; all low + complete passes only in on with allowed types", () => {
    expect(aggregateCard({ ...base, pairs: [p("low"), p("high")] }).result).toBe("high");
    expect(aggregateCard({ ...base, pairs: [p("low"), p("low")] })).toEqual({ result: "low", autoPass: true });
    expect(aggregateCard({ ...base, mode: "warn", pairs: [p("low")] })).toEqual({ result: "low", autoPass: false });
    expect(aggregateCard({ ...base, pairs: [p("low"), p("low", { lowAllowed: false })] })).toEqual({ result: "low", autoPass: false });
  });
  it("one non-low candidate, incomplete reads, a none candidate or no merchant -> not low", () => {
    expect(aggregateCard({ ...base, pairs: [p("low"), p("possible")] }).result).toBe("possible");
    expect(aggregateCard({ ...base, pairs: [p("low"), p("unknown")] }).result).toBe("possible");
    expect(aggregateCard({ ...base, complete: false, pairs: [p("low")] }).result).toBe("possible");
    expect(aggregateCard({ ...base, pairs: [p("low", { none: true })] }).result).toBe("possible");
    expect(aggregateCard({ ...base, noMerchant: true, pairs: [p("low")] }).result).toBe("possible");
    expect(aggregateCard({ ...base, hasEvidence: false, pairs: [p("unknown")] }).result).toBe("unknown");
  });
});

describe("② judgment in the reservation transaction", () => {
  beforeEach(resetEmulators);
  const eA = ev({ approval: "111" }, "10:00", "1234");
  const lowB = ev({ approval: "222" }, "11:00", "1234");
  const highB = ev({ approval: "111" }, "10:00", "1234");

  it("stores HMAC evidence on the member only while the mode allows it", async () => {
    expect((await reserveT("A", [rc("r1", "Costco", ["fa"])], { mode: "record" }, { r1: eA })).ok).toBe(true);
    expect((await memberOf("A")).txn).toEqual(eA);
    expect((await reserveT("Z", [rc("r1", "Other", ["fz"])], { mode: "off" }, { r1: eA })).ok).toBe(true);
    expect((await memberOf("Z")).txn).toBeNull();
  });

  it("off: no effect (② unchanged, nothing recorded)", async () => {
    await reserveT("A", [rc("r1", "Costco", ["fa"])], { mode: "on" }, { r1: eA });
    const b = await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "off", types: ["approval"] }, { r1: lowB });
    expect(kinds(b)).toEqual(["r1:same_info"]);
    expect(b.txnMatch).toEqual({});
  });

  it("record: judged and recorded only (no auto-pass, no display)", async () => {
    await reserveT("A", [rc("r1", "Costco", ["fa"])], { mode: "on" }, { r1: eA });
    const low = await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "record", types: ["approval"] }, { r1: lowB });
    expect(kinds(low)).toEqual(["r1:same_info"]);
    expect(low.txnMatch.r1).toMatchObject({ result: "low", mode: "record", rule: "txn-rule-v1", summaryVersion: 1, expected: 1, compared: 1, complete: true, autoPassed: false });
    const high = await reserveT("C", [rc("r1", "Costco", ["fc"])], { mode: "record" }, { r1: highB });
    expect(kinds(high)).toEqual(["r1:same_info"]); // no sameReceipt flag in record mode
    expect(high.txnMatch.r1.result).toBe("high");
  });

  it("warn: no auto-pass, high flagged for display; an exception card's high is recorded for finance", async () => {
    await reserveT("A", [rc("r1", "Costco", ["fa"])], { mode: "on" }, { r1: eA });
    expect(kinds(await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "warn", types: ["approval"] }, { r1: lowB }))).toEqual(["r1:same_info"]);
    expect(kinds(await reserveT("C", [rc("r1", "Costco", ["fc"])], { mode: "warn" }, { r1: highB }))).toEqual(["r1:same_info:same"]);
    const ex = await reserveT("C", [rc("r1", "Costco", ["fc"], { exception: "같은 날 두 번 결제했습니다" })], { mode: "warn" }, { r1: highB });
    expect(ex.ok).toBe(true);
    expect((await reviewOf("C"))!.txnMatch["1"].r1).toMatchObject({ result: "high", mode: "warn", autoPassed: false, candidates: [{ claimId: "A", receiptId: "r1" }] });
  });

  it("on: auto-pass only when the low rests on an allowed id type; record + member evidence written; no HMAC anywhere", async () => {
    await reserveT("A", [rc("r1", "Costco", ["fa"])], { mode: "on" }, { r1: eA });
    expect(kinds(await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "on", types: ["reference"] }, { r1: lowB }))).toEqual(["r1:same_info"]);
    const b = await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "on", types: ["approval"] }, { r1: lowB });
    expect(b.ok).toBe(true);
    expect(b.warnings).toEqual([]); // no exception reason needed
    const rec = (await reviewOf("B"))!.txnMatch["1"].r1;
    expect(rec).toEqual({ result: "low", mode: "on", rule: "txn-rule-v1", summaryVersion: 1, expected: 1, compared: 1, complete: true, candidates: [{ claimId: "A", receiptId: "r1" }], autoPassed: true });
    expect((await memberOf("B"))).toMatchObject({ exception: false, txn: lowB });
    expect(JSON.stringify(rec)).not.toContain("H~");
    // ① same file always blocks, whatever the evidence says.
    expect(kinds(await reserveT("C", [rc("r1", "Costco", ["fa"])], { mode: "on", types: ["approval"] }, { r1: ev({ approval: "333" }, "12:00") }))).toEqual(["r1:same_file"]);
    // A third card must be low against BOTH A and B.
    const c = await reserveT("C", [rc("r1", "Costco", ["fc"])], { mode: "on", types: ["approval"] }, { r1: ev({ approval: "222" }, "12:00") });
    expect(kinds(c)).toEqual(["r1:same_info"]); // same approval as B -> possible vs B
    expect(c.txnMatch.r1).toMatchObject({ result: "possible", expected: 2, compared: 2, complete: true });
    expect(JSON.stringify([c.conflicts, c.txnMatch])).not.toContain("H~");
  });

  it("unknown: no evidence on the card or the candidate", async () => {
    await reserveT("A", [rc("r1", "Costco", ["fa"])], { mode: "on" }, { r1: null });
    const b = await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "on", types: ["approval"] }, { r1: lowB });
    expect(kinds(b)).toEqual(["r1:same_info"]);
    expect(b.txnMatch.r1).toMatchObject({ result: "unknown", complete: true });
    // No evidence on the card itself.
    const c = await reserveT("C", [rc("r1", "Costco", ["fc"])], { mode: "on", types: ["approval"] }, {});
    expect(kinds(c)).toEqual(["r1:same_info"]);
    expect(c.txnMatch.r1).toMatchObject({ result: "unknown", partialReason: "no_evidence" });
  });

  it("[상호 없음]: current card none -> no reads, not low; a none candidate blocks the auto-pass", async () => {
    await reserveT("A", [rc("r1", "Costco", ["fa"])], { mode: "on" }, { r1: eA });
    const n = await reserveT("N", [rc("r1", null, ["fn"])], { mode: "on", types: ["approval"] }, { r1: lowB });
    expect(kinds(n)).toEqual(["r1:same_info"]);
    expect(n.txnMatch.r1).toMatchObject({ result: "possible", complete: false, partialReason: "no_merchant", compared: 0 });
    await resetEmulators();
    await reserveT("A", [rc("r1", null, ["fa"])], { mode: "on" }, { r1: eA });
    const b = await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "on", types: ["approval"] }, { r1: lowB });
    expect(kinds(b)).toEqual(["r1:same_info"]);
    expect(b.txnMatch.r1).toMatchObject({ result: "possible", complete: true, compared: 1 });
  });

  it("completeness: summary count that does not match the members read -> not complete, ② applies", async () => {
    await seedKey(12000, [{ claimId: "A", merchant: "Costco", txn: eA }], { countsExtra: 1 });
    const b = await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "on", types: ["approval"] }, { r1: lowB });
    expect(kinds(b)).toEqual(["r1:same_info"]);
    expect(b.txnMatch.r1).toMatchObject({ result: "possible", expected: 2, compared: 1, complete: false, partialReason: "count_mismatch", summaryVersion: 7 });
  });

  it("budget: more than 20 candidates for one card -> not read, ② applies", async () => {
    const many = Array.from({ length: 21 }, (_, i) => ({ claimId: `C${i}`, merchant: "Costco", txn: ev({ approval: `9${i}` }, "09:00") }));
    await seedKey(12000, many);
    const b = await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "on", types: ["approval"] }, { r1: lowB });
    expect(kinds(b)).toEqual(["r1:same_info"]);
    expect(b.txnMatch.r1).toMatchObject({ expected: 21, compared: 0, complete: false, partialReason: "budget" });
  });

  it("overflow summary: read with the merchant condition up to budget+1; within the budget it can pass, over it cannot", async () => {
    const few = Array.from({ length: 3 }, (_, i) => ({ claimId: `C${i}`, merchant: "Costco", txn: ev({ approval: `9${i}` }, "09:00") }));
    await seedKey(12000, [...few, { claimId: "OTHER", merchant: "Safeway", txn: null }], { overflow: true });
    const ok = await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "on", types: ["approval"] }, { r1: lowB });
    expect(ok.ok).toBe(true);
    expect(ok.txnMatch.r1).toMatchObject({ result: "low", compared: 3, complete: true, autoPassed: true });
    expect(ok.txnMatch.r1.expected).toBeUndefined();
    await resetEmulators();
    const many = Array.from({ length: 21 }, (_, i) => ({ claimId: `C${i}`, merchant: "Costco", txn: ev({ approval: `9${i}` }, "09:00") }));
    await seedKey(12000, many, { overflow: true });
    const over = await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "on", types: ["approval"] }, { r1: lowB });
    expect(kinds(over)).toEqual(["r1:same_info"]);
    expect(over.txnMatch.r1).toMatchObject({ complete: false, partialReason: "budget", compared: 20 });
  });

  it("submission budget (100) across cards: the card that no longer fits is not read", async () => {
    const amounts = [1001, 1002, 1003, 1004, 1005];
    for (const amt of amounts) {
      await seedKey(amt, Array.from({ length: 20 }, (_, i) => ({ claimId: `K${amt}_${i}`, merchant: "Costco", txn: ev({ approval: `${amt}${i}` }, "09:00") })));
    }
    const cards = amounts.map((amt, i) => rc(`r${i}`, "Costco", [`f${i}`], { amount: amt }));
    const evid = Object.fromEntries(cards.map((c, i) => [c.receiptId, ev({ approval: `X${i}` }, "11:00")]));
    const r = await reserveT("B", cards, { mode: "on", types: ["approval"] }, evid);
    expect(kinds(r)).toEqual(["r4:same_info"]);
    expect(r.txnMatch.r3).toMatchObject({ result: "low", compared: 20, complete: true, autoPassed: true });
    expect(r.txnMatch.r4).toMatchObject({ complete: false, partialReason: "budget", compared: 0 });
  });

  it("resubmit: the claim's own members are excluded from the expected count and the candidates", async () => {
    await reserveT("A", [rc("r1", "Costco", ["fa"])], { mode: "on" }, { r1: eA });
    expect((await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "on", types: ["approval"] }, { r1: lowB })).ok).toBe(true);
    // A's next round: candidates = B only.
    const a2 = await reserveT("A", [rc("r1", "Costco", ["fa"])], { mode: "on", types: ["approval"] }, { r1: eA }, { mode: "resubmit", round: 2 });
    expect(a2.ok).toBe(true);
    expect(a2.txnMatch.r1).toMatchObject({ result: "low", expected: 1, compared: 1, complete: true, candidates: [{ claimId: "B", receiptId: "r1" }] });
    expect((await reviewOf("A"))!.txnMatch["2"].r1.autoPassed).toBe(true);
  });

  it("same claim: other cards are compared pairwise (not in the external count)", async () => {
    const two = [rc("r1", "Costco", ["f1"]), rc("r2", "Costco", ["f2"])];
    const ok = await reserveT("S", two, { mode: "on", types: ["approval"] }, { r1: eA, r2: lowB });
    expect(ok.ok).toBe(true);
    expect(ok.txnMatch.r1).toMatchObject({ result: "low", compared: 1, complete: true, candidates: [{ claimId: "S", receiptId: "r2" }] });
    expect(ok.txnMatch.r1.expected).toBeUndefined();
    await resetEmulators();
    const bad = await reserveT("S", two, { mode: "on", types: ["approval"] }, { r1: eA, r2: highB });
    expect(kinds(bad)).toEqual(["r1:same_info_in_claim:same", "r2:same_info_in_claim:same"]);
  });

  it("restore re-judges with the released member's carried evidence", async () => {
    await reserveT("A", [rc("r1", "Costco", ["fa"])], { mode: "on" }, { r1: eA });
    await reserveT("B", [rc("r1", "Costco", ["fb"])], { mode: "on", types: ["approval"] }, { r1: lowB });
    await release("B");
    await db.doc("settings/features").set({ txnMatch: "on", txnMatchTypes: ["approval"] });
    await db.doc("claims/B").set({ departmentCode: "10.1", claimantEmailKey: "b@example.com" });
    const r = await db.runTransaction(async (tx) => {
      const prep = await prepareReservations(tx, { claimId: "B", round: 1, receipts: [toReservation(rc("r1", "Costco", ["fb"]))], mode: "restore" });
      if (prep.ok) prep.commit(tx);
      return prep;
    });
    expect(r.ok).toBe(true);
    expect(r.txnMatch.r1).toMatchObject({ result: "low", autoPassed: true });
    expect((await memberOf("B")).txn).toEqual(lowB);
    // Department outside a department-limited pilot -> off: plain ② (restore refused).
    await release("B");
    await db.doc("settings/features").set({ txnMatch: "on", txnMatchTypes: ["approval"], txnMatchScope: { departmentCodes: ["20.1"] } });
    const off = await db.runTransaction((tx) => prepareReservations(tx, { claimId: "B", round: 1, receipts: [toReservation(rc("r1", "Costco", ["fb"]))], mode: "restore" }));
    expect(kinds(off)).toEqual(["r1:same_info"]);
  });
});

describe("6.10 drafting rule (applyTxnToOwn)", () => {
  const match = (txn: MemberTxn | null, strength: "strong" | "weak" = "strong") => ({ strength, member: { txn } }) as any;
  const res = (matches: any[], o: { partial?: boolean; total?: number | null } = {}) =>
    ({ cardId: "c", status: "checked", matches, partial: o.partial ?? false, total: o.total === undefined ? matches.length : o.total }) as any;
  const on = { mode: "on" as TxnMode, settings: { mode: "on" as TxnMode, types: ["approval"] as TxnIdType[], scope: null } };
  const mine = ev({ approval: "111" }, "10:00");

  it("low and complete -> suppressed; partial / weak / no evidence / not on -> unchanged", () => {
    const low = match(ev({ approval: "222" }, "11:00"));
    expect(applyTxnToOwn(res([low]), mine, "costco", on).suppress).toBe(true);
    expect(applyTxnToOwn(res([low], { partial: true, total: null }), mine, "costco", on).suppress).toBe(false);
    expect(applyTxnToOwn(res([low], { total: 6 }), mine, "costco", on).suppress).toBe(false);
    expect(applyTxnToOwn(res([match(ev({ approval: "222" }, "11:00"), "weak")]), mine, "costco", on).suppress).toBe(false);
    expect(applyTxnToOwn(res([low]), null, "costco", on).suppress).toBe(false);
    expect(applyTxnToOwn(res([low]), mine, "costco", { ...on, mode: "warn" }).suppress).toBe(false);
    expect(applyTxnToOwn(res([low, match(null)]), mine, "costco", on).suppress).toBe(false);
  });

  it("high -> flagged only when the mode allows display", () => {
    const high = match(ev({ approval: "111" }, "10:00"));
    expect(applyTxnToOwn(res([high]), mine, "costco", on).sameReceipt).toEqual([true]);
    expect(applyTxnToOwn(res([high]), mine, "costco", { ...on, mode: "warn" }).sameReceipt).toEqual([true]);
    expect(applyTxnToOwn(res([high]), mine, "costco", { ...on, mode: "record" }).sameReceipt).toEqual([false]);
    expect(applyTxnToOwn(res([high]), mine, "costco", { ...on, mode: "off" }).sameReceipt).toEqual([false]);
  });
});
