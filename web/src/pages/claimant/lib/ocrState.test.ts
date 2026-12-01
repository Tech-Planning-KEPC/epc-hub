// Auto-read screen rules (design 6.9.1, 6.9.2, 6.9.3 화면 쪽; 14장 휴대폰 화면 rows).
import { describe, expect, it } from "vitest";
import { newReceipt, ownDupResetAfter, textOnly, toServerForm, emptyForm, type UiFile, type UiReceipt } from "./formModel";
import {
  acceptable,
  applyCallError,
  applyResponse,
  applySuggestion,
  beginRequest,
  cardsNeedingConfirm,
  confirmCard,
  fingerprintOf,
  hadAutoValues,
  highlightOn,
  isMixedCard,
  latestConsentGen,
  koreanDateText,
  markManual,
  markSlow,
  newOcrRequestId,
  phaseText,
  pollAt,
  provOf,
  readValueText,
  renewVisible,
  retryVisible,
  runRefForSubmit,
  slotIdsToRead,
  storableReceipt,
  suggestionFor,
  syncPhotos,
  turnOffCard,
  type SuggestResponse,
} from "./ocrState";

const RUN = `r_${"a".repeat(48)}`;
const photo = (slotId: string, generation: string, over: Partial<UiFile> = {}): UiFile => ({
  key: `k_${slotId}`,
  kind: "new",
  slotId,
  generation,
  contentType: "image/jpeg",
  sizeBytes: 100,
  status: "done",
  ...over,
});
const card = (files: UiFile[], over: Partial<UiReceipt> = {}): UiReceipt => ({ ...newReceipt(), receiptId: "r1", files, ...over });
const resp = (requestId: string, over: Partial<SuggestResponse> = {}): SuggestResponse => ({
  requestId,
  runRef: RUN,
  runId: "u_run00001",
  status: "ok",
  canRetry: false,
  retryAfter: null,
  totalCents: 1234,
  receiptDate: "2026-03-04",
  merchant: "Costco <b>Wholesale</b>",
  ...over,
});

/** Card with photo s1, a start request sent in session 1, and the response applied. */
function readCard(over: Partial<UiReceipt> = {}, r: Partial<SuggestResponse> = {}) {
  let c = card([photo("s1", "111")], over);
  c = beginRequest(c, { reqId: "q1", session: 1, nowMs: 1000, kind: "start" });
  return applyResponse(c, resp("q1", r), 1, 1);
}

describe("attachment fingerprint (6.9.2)", () => {
  it("uses uploaded new photos' slot id + generation, order-independent; PDFs and kept files excluded", () => {
    const a = card([photo("s1", "1"), photo("s2", "2")]);
    const b = card([photo("s2", "2"), photo("s1", "1")]);
    expect(fingerprintOf(a)).toBe(fingerprintOf(b));
    expect(fingerprintOf(card([photo("s1", "1"), photo("s2", "3")]))).not.toBe(fingerprintOf(a));
    const mixed = card([
      { key: "e", kind: "existing", fileId: "f_1", contentType: "image/jpeg", sizeBytes: 1, status: "done" },
      photo("s3", "9"),
      photo("p1", "5", { contentType: "application/pdf" }),
      photo("s4", "6", { status: "uploading" }),
    ]);
    expect(fingerprintOf(mixed)).toBe("s3#9");
    expect(slotIdsToRead(mixed)).toEqual(["s3"]);
    expect(isMixedCard(mixed)).toBe(true);
    expect(isMixedCard(a)).toBe(false);
  });
});

describe("responses (6.9.3 화면 반영)", () => {
  it("fills empty fields as unconfirmed, with text badges; merchant kept as plain text", () => {
    const c = readCard();
    expect(c.receiptAmount).toBe("12.34");
    expect(c.receiptDate).toBe("2026-03-04");
    expect(c.merchant).toBe("Costco <b>Wholesale</b>");
    expect(provOf(c, "receiptAmount")).toBe("auto");
    expect(cardsNeedingConfirm({ receipts: [c] })).toHaveLength(1);
    expect(c.ocr!.phase).toBe("ok");
    expect(runRefForSubmit(c)).toBe(RUN);
  });

  it("never overwrites typed values; offers the read value with [사진과 일치, 적용] for that field only", () => {
    const c = readCard({ receiptAmount: "12.00", merchant: "costco  <b>wholesale</b>" });
    expect(c.receiptAmount).toBe("12.00");
    expect(provOf(c, "receiptAmount")).toBe("manual");
    expect(provOf(c, "receiptDate")).toBe("auto");
    expect(suggestionFor(c, "receiptAmount")).toBe("12.34");
    // Different case is still a different value on screen -> suggested.
    expect(suggestionFor(c, "merchant")).toBe("Costco <b>Wholesale</b>");
    const applied = applySuggestion(c, "receiptAmount");
    expect(applied.receiptAmount).toBe("12.34");
    expect(provOf(applied, "receiptAmount")).toBe("confirmed");
    expect(provOf(applied, "merchant")).toBe("manual");
    expect(suggestionFor(applied, "receiptAmount")).toBeNull();
    // "$12.34" equals 12.34 -> no suggestion.
    expect(suggestionFor({ ...c, receiptAmount: "$12.34" }, "receiptAmount")).toBeNull();
  });

  it("auto-read changes to date/amount/merchant clear [계속 청구] (6.10 처리 흐름 6); unchanged values keep it", () => {
    const ack = { kind: "own_strong" as const, reason: "같은 영수증의 나머지 금액입니다" };
    const c = { ...readCard({ receiptAmount: "12.00", merchant: "Costco", receiptDate: "2026-03-04" }), duplicateAck: ack };
    // [사진과 일치, 적용] changes the amount -> cleared.
    expect(ownDupResetAfter(c, applySuggestion(c, "receiptAmount")).duplicateAck).toBeNull();
    // Confirming changes no value -> kept.
    expect(ownDupResetAfter(c, confirmCard(c)).duplicateAck).toEqual(ack);
    // Photo change / switch off clearing an auto-filled value -> cleared.
    const auto = { ...readCard(), duplicateAck: ack };
    expect(ownDupResetAfter(auto, turnOffCard(auto)).duplicateAck).toBeNull();
    const moved = { ...auto, files: [photo("s2", "222")] };
    expect(ownDupResetAfter(moved, syncPhotos(moved)).duplicateAck).toBeNull();
    // A response filling an empty field after [계속 청구] -> cleared.
    let e = card([photo("s1", "111")], { receiptAmount: "12.34", merchant: "Costco", duplicateAck: ack });
    e = beginRequest(e, { reqId: "q1", session: 1, nowMs: 1000, kind: "start" });
    expect(ownDupResetAfter(e, applyResponse(e, resp("q1"), 1, 1)).duplicateAck).toBeNull();
    // No change at all returns the same object.
    expect(ownDupResetAfter(c, c)).toBe(c);
  });

  it("[상호 없음] is not filled by a read merchant", () => {
    const c = readCard({ noMerchant: true });
    expect(c.merchant).toBe("");
    expect(c.noMerchant).toBe(true);
    expect(provOf(c, "merchant")).toBe("manual");
  });

  it("drops responses of an older request, another session or other photos", () => {
    let c = card([photo("s1", "111")]);
    c = beginRequest(c, { reqId: "q1", session: 1, nowMs: 0, kind: "start" });
    c = beginRequest(c, { reqId: "q2", session: 1, nowMs: 10, kind: "status" });
    expect(applyResponse(c, resp("q1"), 1, 1)).toBe(c); // earlier request's late answer
    expect(applyResponse(c, resp("q2"), 1, 2)).toBe(c); // switched off/on since (new session)
    const moved = { ...c, files: [photo("s1", "111"), photo("s2", "222")] };
    expect(acceptable(moved, "q2", 1, 1)).toBe(false); // photos changed
    expect(applyResponse(moved, resp("q2"), 1, 1)).toBe(moved);
    expect(applyResponse(c, resp("q2"), 1, 1).receiptAmount).toBe("12.34");
  });

  it("a confirmed card is frozen: a later response does not change or add values", () => {
    let c = readCard({}, { totalCents: null, status: "partial" });
    c = { ...c, merchant: "Costco" }; // typed after the read
    c = markManual(readCard({}, { totalCents: null, status: "partial" }), c);
    c = confirmCard(c);
    expect(provOf(c, "receiptDate")).toBe("confirmed");
    expect(c.ocr!.frozen).toBe(true);
    c = beginRequest(c, { reqId: "q9", session: 1, nowMs: 2000, kind: "status" });
    const after = applyResponse(c, resp("q9", { totalCents: 5555 }), 1, 1);
    expect(after.receiptAmount).toBe("");
    expect(provOf(after, "receiptAmount")).toBe("manual");
    expect(after.receiptDate).toBe("2026-03-04");
    expect(cardsNeedingConfirm({ receipts: [after] })).toHaveLength(0);
  });

  it("typing in an auto field makes it 직접 입력", () => {
    const c = readCard();
    const typed = markManual(c, { ...c, receiptAmount: "12.35" });
    expect(provOf(typed, "receiptAmount")).toBe("manual");
    expect(provOf(typed, "receiptDate")).toBe("auto");
    const noM = markManual(c, { ...c, noMerchant: true });
    expect(provOf(noM, "merchant")).toBe("manual");
  });

  it("call errors and 45-second stop", () => {
    let c = card([photo("s1", "1")]);
    c = beginRequest(c, { reqId: "q1", session: 1, nowMs: 5000, kind: "start" });
    expect(phaseText(c.ocr)).toBe("사진을 읽는 중입니다…");
    expect(markSlow(c, 4999)).toBe(c);
    const slow = markSlow(c, 5000);
    expect(phaseText(slow.ocr)).toBe("아직 읽는 중입니다. 직접 입력해도 됩니다");
    const err = applyCallError(c, "q1", "ocr_pdf_unsupported");
    expect(phaseText(err.ocr)).toBe("PDF는 자동으로 읽지 않습니다. 직접 입력해 주세요");
    expect(applyCallError(c, "other", "x")).toBe(c);
    expect(renewVisible(err.ocr)).toBe(true);
  });
});

describe("retry and renew buttons, polling schedule", () => {
  it("polls at 2, 6, 14, 30 seconds and stops before 45", () => {
    expect([0, 1, 2, 3, 4].map((i) => pollAt(1000, i))).toEqual([3000, 7000, 15000, 31000, null]);
  });

  it("[다시 읽기] only when canRetry and retryAfter passed; never for unreadable; [새로 읽기] after stale", () => {
    const failed = readCard({}, { status: "failed", canRetry: true, retryAfter: 5000, totalCents: null, receiptDate: null, merchant: null });
    expect(retryVisible(failed.ocr, 4999)).toBe(false);
    expect(retryVisible(failed.ocr, 5000)).toBe(true);
    const noMore = readCard({}, { status: "expired", canRetry: false, retryAfter: null });
    expect(retryVisible(noMore.ocr, 9e12)).toBe(false);
    const unread = readCard({}, { status: "unreadable", canRetry: true, totalCents: null, receiptDate: null, merchant: null });
    expect(retryVisible(unread.ocr, 9e12)).toBe(false);
    expect(phaseText(unread.ocr)).toBe("자동으로 읽지 못했습니다. 직접 입력해 주세요");
    const stale = readCard({}, { status: "stale", runRef: null, runId: null, totalCents: null, receiptDate: null, merchant: null });
    expect(renewVisible(stale.ocr)).toBe(true);
    expect(stale.receiptAmount).toBe("");
    expect(runRefForSubmit(stale)).toBeNull();
  });
});

describe("photo changes, switching off, device storage (6.9.1)", () => {
  it("photo change: unconfirmed values cleared, confirmed -> 다시 확인 필요, typed kept", () => {
    let c = readCard({ merchant: "Mine" });
    c = applySuggestion(c, "receiptDate"); // no-op for an auto field already equal -> stays auto
    c = confirmCard({ ...c });
    c = { ...c, ocr: { ...c.ocr!, prov: { ...c.ocr!.prov, receiptAmount: "auto" } } };
    const changed = syncPhotos({ ...c, files: [photo("s1", "111"), photo("s2", "222")] });
    expect(changed.receiptAmount).toBe("");
    expect(provOf(changed, "receiptDate")).toBe("recheck");
    expect(changed.receiptDate).toBe("2026-03-04");
    expect(changed.merchant).toBe("Mine");
    expect(provOf(changed, "merchant")).toBe("manual");
    expect(changed.ocr!.read).toBeNull();
    expect(changed.ocr!.reqId).toBeNull();
    expect(runRefForSubmit(changed)).toBeNull();
    expect(cardsNeedingConfirm({ receipts: [changed] })).toHaveLength(1);
    // Reordering photos only does not change anything.
    const same = readCard();
    expect(syncPhotos({ ...same, files: [...same.files].reverse() })).toEqual({ ...same, files: [...same.files].reverse() });
  });

  it("switch off clears unconfirmed values, keeps confirmed/typed, and drops late responses", () => {
    let c = readCard({ merchant: "Typed" });
    c = applySuggestion(c, "merchant");
    const off = turnOffCard(c);
    expect(off.receiptAmount).toBe("");
    expect(off.receiptDate).toBe("");
    expect(off.merchant).toBe("Costco <b>Wholesale</b>");
    expect(provOf(off, "merchant")).toBe("confirmed");
    expect(cardsNeedingConfirm({ receipts: [off] })).toHaveLength(0);
    expect(applyResponse(off, resp("q1"), 1, 1)).toBe(off);
  });

  it("device storage keeps only confirmed values; no OCR state; runRef goes to the server form", () => {
    let c = readCard();
    c = applySuggestion({ ...c, merchant: "x" }, "merchant");
    c = { ...c, ocr: { ...c.ocr!, prov: { ...c.ocr!.prov, receiptDate: "recheck" } } };
    const s = storableReceipt(c);
    expect(s.receiptAmount).toBe("");
    expect(s.receiptDate).toBe("");
    expect(s.merchant).toBe("Costco <b>Wholesale</b>");
    expect(s.ocr).toBeNull();
    const f = { ...emptyForm(), receipts: [c] };
    expect(textOnly(f).receipts[0].receiptAmount).toBe("");
    expect(JSON.stringify(textOnly(f))).not.toContain(RUN);
    expect(toServerForm(f).receipts[0].runRef).toBe(RUN);
    expect(toServerForm({ ...emptyForm(), receipts: [newReceipt()] }).receipts[0].runRef).toBeNull();
    expect(hadAutoValues(c)).toBe(true);
    expect(hadAutoValues(newReceipt())).toBe(false);
  });
});

describe("texts and consent", () => {
  it("dates and amounts are shown unambiguously", () => {
    expect(koreanDateText("2026-03-04")).toBe("2026년 3월 4일");
    expect(readValueText("receiptDate", "2026-12-25")).toBe("2026년 12월 25일");
    expect(readValueText("receiptAmount", "1234.5")).toBe("$1,234.50");
  });

  it("remembered choice only highlights [켜기] in normal mode with the same notice version", () => {
    expect(highlightOn(false, "ocr-notice-v1")).toBe(true);
    expect(highlightOn(true, "ocr-notice-v1")).toBe(false);
    expect(highlightOn(false, "ocr-notice-v0")).toBe(false);
    expect(highlightOn(false, null)).toBe(false);
  });

  it("request ids match the server format", () => {
    const ids = Array.from({ length: 50 }, () => newOcrRequestId("c"));
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(new Set(ids).size).toBe(50);
  });
});

describe("consent gen seed (6.9.1 동의 세대)", () => {
  it("takes the larger valid gen; missing or bad values never lower it", () => {
    expect(latestConsentGen(0, 3)).toBe(3);
    expect(latestConsentGen(5, 3)).toBe(5);
    expect(latestConsentGen(2, undefined)).toBe(2);
    expect(latestConsentGen(undefined, null)).toBe(0);
    expect(latestConsentGen(1, -4)).toBe(1);
    expect(latestConsentGen(1, 2.5)).toBe(1);
    expect(latestConsentGen(1, Number.NaN)).toBe(1);
  });
});
