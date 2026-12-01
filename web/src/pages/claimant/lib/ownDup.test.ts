// 6.10 own-claim notice on the claim form: texts, [계속 청구] reason, clearing on value change.
import { describe, expect, it } from "vitest";
import {
  newReceipt,
  ownDupNotice,
  ownDupReady,
  ownDupSignature,
  receiptProblems,
  textOnly,
  toServerForm,
  withOwnDupReset,
  emptyForm,
  type OwnCheckResult,
  type UiReceipt,
} from "./formModel";

const card = (over: Partial<UiReceipt> = {}): UiReceipt => ({ ...newReceipt(), receiptDate: "2026-10-01", receiptAmount: "50.00", merchant: "Costco", ...over });
const res = (over: Partial<OwnCheckResult> = {}): OwnCheckResult => ({ cardId: "k", status: "checked", matches: [], more: 0, partial: false, ...over });
const m = (over: Partial<OwnCheckResult["matches"][number]> = {}) => ({ strength: "strong" as const, claimNo: "2026-0012", submittedOn: "2026-10-05", progress: "paid" as const, ...over });

describe("own-claim notice text (6.10 처리 흐름 4-5)", () => {
  it("one strong match: the design sentence with number, Pacific date and progress", () => {
    expect(ownDupNotice(res({ matches: [m()] }))).toEqual({
      lines: ["이전에 청구한 2026-0012(2026년 10월 5일 제출, 지급 완료)의 영수증과 날짜·상호·금액이 같습니다."],
      ask: true,
    });
  });

  it("weak only: no merchant wording; '외 N건' only when complete; partial says so without a count", () => {
    const weak = ownDupNotice(res({ matches: [m({ strength: "weak", progress: "in_progress" })], more: 3 }))!;
    expect(weak.lines[0]).toContain("날짜·금액이 같습니다(한쪽이 상호 없음)");
    expect(weak.lines).toHaveLength(1);
    expect(weak.lines[0]).toMatch(/\(외 3건\)$/);
    const partial = ownDupNotice(res({ matches: [m()], more: null, partial: true }))!;
    expect(partial.lines).toHaveLength(1);
    expect(partial.lines[0]).toMatch(/\(일부만 확인\)$/);
    expect(partial.lines.join(" ")).not.toMatch(/외 \d+건/);
  });

  it("unchecked / partial without matches / nothing found / invalid", () => {
    expect(ownDupNotice(res({ status: "unchecked", more: null, partial: true }))).toEqual({
      lines: ["본인 청구 확인을 하지 못했습니다. 제출 때 다시 확인합니다."],
      ask: false,
    });
    expect(ownDupNotice(res({ partial: true, more: null }))?.ask).toBe(false);
    expect(ownDupNotice(res())).toBeNull();
    expect(ownDupNotice(res({ status: "invalid" }))).toBeNull();
  });
});

describe("[계속 청구] reason", () => {
  it("needs 10+ characters and is sent as duplicateAck; not stored on the device", () => {
    const r = card({ duplicateAck: { kind: "own_strong", reason: "짧음" } });
    expect(receiptProblems(r, "2026-11-30").map((p) => p.field)).toContain("duplicateAck");
    const ok = card({ duplicateAck: { kind: "own_strong", reason: "같은 영수증의 나머지 금액입니다" } });
    expect(receiptProblems(ok, "2026-11-30").map((p) => p.field)).not.toContain("duplicateAck");
    const f = { ...emptyForm(), receipts: [ok] };
    expect(toServerForm(f).receipts[0].duplicateAck).toEqual({ kind: "own_strong", reason: "같은 영수증의 나머지 금액입니다" });
    expect(textOnly(f).receipts[0].duplicateAck).toBeNull();
  });

  it("changing date, amount or merchant clears it (and the old result no longer applies); other edits keep it", () => {
    const r = card({ duplicateAck: { kind: "own_strong", reason: "같은 영수증의 나머지 금액입니다" } });
    const sig = ownDupSignature(r);
    expect(withOwnDupReset(r, { receiptAmount: "51.00" }).duplicateAck).toBeNull();
    expect(withOwnDupReset(r, { merchant: "Target" }).duplicateAck).toBeNull();
    expect(withOwnDupReset(r, { noMerchant: true }).duplicateAck).toBeNull();
    expect(withOwnDupReset(r, { receiptDate: "2026-10-02" }).duplicateAck).toBeNull();
    expect(ownDupSignature(withOwnDupReset(r, { merchant: "Target" }))).not.toBe(sig);
    expect(withOwnDupReset(r, { partialReason: "개인 구매분" }).duplicateAck).not.toBeNull();
  });

  it("checks only when date, amount and merchant (or [상호 없음]) are usable", () => {
    expect(ownDupReady(card())).toBe(true);
    expect(ownDupReady(card({ merchant: "", noMerchant: true }))).toBe(true);
    expect(ownDupReady(card({ merchant: "" }))).toBe(false);
    expect(ownDupReady(card({ receiptAmount: "" }))).toBe(false);
    expect(ownDupReady(card({ receiptDate: "2026-1" }))).toBe(false);
  });
});
