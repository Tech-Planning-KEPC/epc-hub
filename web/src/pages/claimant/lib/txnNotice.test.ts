// 1.17 ② 보조 판정 wording on the claimant card (6.8 판정 table, 6.10 작성 중 본인 확인) and the finance display rule.
import { describe, expect, it } from "vitest";
import { ownDupNotice, type OwnCheckResult } from "./formModel";
import { conflictKindsByCard } from "./submitResult";
import { txnViewOf } from "../../duplicates/useTxnMatch";

const m = (over: Partial<OwnCheckResult["matches"][number]> = {}) => ({ strength: "strong" as const, claimNo: "2026-0012", submittedOn: "2026-10-05", progress: "paid" as const, ...over });
const res = (matches: OwnCheckResult["matches"]): OwnCheckResult => ({ cardId: "k", status: "checked", matches, more: 0, partial: false });

describe("claimant wording", () => {
  it("submit conflict judged 매우 높음 adds the 'same_receipt' marker before the ② kind", () => {
    expect(conflictKindsByCard([{ receiptId: "r1", kind: "same_info", sameReceipt: true }, { receiptId: "r2", kind: "same_info" }])).toEqual({
      r1: ["same_receipt", "same_info"],
      r2: ["same_info"],
    });
  });

  it("6.10 high match: '같은 영수증으로 보입니다' sentence; other matches keep the usual sentence", () => {
    expect(ownDupNotice(res([m({ sameReceipt: true })]))).toEqual({ lines: ["이전에 청구한 2026-0012의 영수증과 같은 영수증으로 보입니다."], ask: true });
    const mixed = ownDupNotice(res([m({ sameReceipt: true }), m({ claimNo: "2026-0020" })]))!;
    expect(mixed.lines).toHaveLength(2);
    expect(mixed.lines[1]).toContain("2026-0020");
    expect(mixed.lines[1]).toContain("날짜·상호·금액이 같습니다");
  });
});

describe("finance display rule", () => {
  it("high only in a display mode stored with the decision; low line only when auto-passed", () => {
    expect(txnViewOf({ result: "high", mode: "warn" })).toEqual({ sameReceipt: true, lowPassed: false });
    expect(txnViewOf({ result: "high", mode: "record" })).toEqual({ sameReceipt: false, lowPassed: false });
    expect(txnViewOf({ result: "low", mode: "on", autoPassed: true })).toEqual({ sameReceipt: false, lowPassed: true });
    expect(txnViewOf({ result: "low", mode: "record", autoPassed: false })).toEqual({ sameReceipt: false, lowPassed: false });
    expect(txnViewOf(null)).toEqual({ sameReceipt: false, lowPassed: false });
  });
});
