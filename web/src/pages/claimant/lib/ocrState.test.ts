// Auto-read screen rules (design 6.9.1 입력칸 채우기 (1.14 단순화), 6.9.2, 6.9.3 화면 쪽).
import { describe, expect, it } from "vitest";
import { newReceipt, ownDupResetAfter, textOnly, toServerForm, emptyForm, type UiFile, type UiReceipt } from "./formModel";
import {
  acceptable,
  applyCallError,
  applyResponse,
  beginRequest,
  cardsWithAutoValues,
  fingerprintOf,
  isAutoFilled,
  isOcrBusy,
  OCR_LOCK_MS,
  expireLock,
  releaseLock,
  startLock,
  koreanDateText,
  markManual,
  markSlow,
  newOcrRequestId,
  pollAt,
  runRefForSubmit,
  slotIdsToRead,
  storableReceipt,
  syncPhotos,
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

/** Send a start for the card's current photos and apply the response. */
function read(c: UiReceipt, reqId: string, r: Partial<SuggestResponse> = {}) {
  const sent = beginRequest(syncPhotos(c), { reqId, nowMs: 1000, kind: "start" });
  return applyResponse(sent, resp(reqId, r));
}
const readCard = (over: Partial<UiReceipt> = {}, r: Partial<SuggestResponse> = {}) => read(card([photo("s1", "111")], over), "q1", r);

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
  });
});

describe("filling fields (6.9.1 입력칸 채우기)", () => {
  it("fills empty fields directly as plain values; merchant kept as plain text", () => {
    const c = readCard();
    expect(c.receiptAmount).toBe("12.34");
    expect(c.receiptDate).toBe("2026-03-04");
    expect(c.merchant).toBe("Costco <b>Wholesale</b>");
    expect(isAutoFilled(c, "receiptAmount")).toBe(true);
    expect(c.ocr!.phase).toBe("ok");
    expect(runRefForSubmit(c)).toBe(RUN);
  });

  it("never overwrites typed values", () => {
    const c = readCard({ receiptAmount: "12.00", merchant: "Mine" });
    expect(c.receiptAmount).toBe("12.00");
    expect(c.merchant).toBe("Mine");
    expect(isAutoFilled(c, "receiptAmount")).toBe(false);
    expect(isAutoFilled(c, "receiptDate")).toBe(true);
  });

  it("[상호 없음] is not filled by a read merchant", () => {
    const c = readCard({ noMerchant: true });
    expect(c.merchant).toBe("");
    expect(c.noMerchant).toBe(true);
    expect(isAutoFilled(c, "merchant")).toBe(false);
  });

  it("typing in an auto-filled field makes it the user's: later results never change it", () => {
    const c = readCard();
    const typed = markManual(c, { ...c, receiptAmount: "12.35" });
    expect(isAutoFilled(typed, "receiptAmount")).toBe(false);
    expect(isAutoFilled(typed, "receiptDate")).toBe(true);
    expect(isAutoFilled(markManual(c, { ...c, noMerchant: true }), "merchant")).toBe(false);
    const again = read({ ...typed, files: [photo("s1", "111"), photo("s2", "222")] }, "q2", { totalCents: 9999, receiptDate: "2026-03-05" });
    expect(again.receiptAmount).toBe("12.35");
    expect(again.receiptDate).toBe("2026-03-05");
  });

  it("auto-read changes to date/amount/merchant clear [계속 청구] (6.10 처리 흐름 6); unchanged values keep it", () => {
    const ack = { kind: "own_strong" as const, reason: "같은 영수증의 나머지 금액입니다" };
    let e = card([photo("s1", "111")], { receiptAmount: "12.34", merchant: "Costco", duplicateAck: ack });
    e = beginRequest(e, { reqId: "q1", nowMs: 1000, kind: "start" });
    expect(ownDupResetAfter(e, applyResponse(e, resp("q1"))).duplicateAck).toBeNull();
    const full = card([photo("s1", "111")], { receiptAmount: "12.34", merchant: "Costco", receiptDate: "2026-03-04", duplicateAck: ack });
    const same = beginRequest(full, { reqId: "q1", nowMs: 1000, kind: "start" });
    expect(ownDupResetAfter(same, applyResponse(same, resp("q1"))).duplicateAck).toEqual(ack);
    expect(ownDupResetAfter(same, same)).toBe(same);
  });

  it("drops responses of an older request or other photos", () => {
    let c = card([photo("s1", "111")]);
    c = beginRequest(c, { reqId: "q1", nowMs: 0, kind: "start" });
    c = beginRequest(c, { reqId: "q2", nowMs: 10, kind: "status" });
    expect(applyResponse(c, resp("q1"))).toBe(c); // earlier request's late answer
    const moved = { ...c, files: [photo("s1", "111"), photo("s2", "222")] };
    expect(acceptable(moved, "q2")).toBe(false); // photos changed
    expect(applyResponse(moved, resp("q2"))).toBe(moved);
    expect(applyResponse(c, resp("q2")).receiptAmount).toBe("12.34");
  });

  it("failures and the 45-second stop change no field", () => {
    let c = card([photo("s1", "1")]);
    c = beginRequest(c, { reqId: "q1", nowMs: 5000, kind: "start" });
    expect(markSlow(c, 4999)).toBe(c);
    expect(markSlow(c, 5000).ocr!.phase).toBe("slow");
    const err = applyCallError(c, "q1");
    expect(err.receiptAmount).toBe("");
    expect(err.ocr!.phase).toBe("error");
    expect(applyCallError(c, "other")).toBe(c);
    const unread = readCard({}, { status: "unreadable", totalCents: null, receiptDate: null, merchant: null });
    expect([unread.receiptAmount, unread.receiptDate, unread.merchant]).toEqual(["", "", ""]);
    const stale = readCard({}, { status: "stale", runRef: null, runId: null, totalCents: null, receiptDate: null, merchant: null });
    expect(runRefForSubmit(stale)).toBeNull();
  });
});

describe("photo changes (6.9.1)", () => {
  it("auto-filled values are replaced by the new result, or emptied when it lacks the field; typed values stay", () => {
    let c = readCard({ merchant: "Mine" });
    expect(c.merchant).toBe("Mine");
    c = { ...c, files: [photo("s1", "111"), photo("s2", "222")] };
    const synced = syncPhotos(c);
    // Values stay until the new result arrives; late answers for the old photos are dropped.
    expect(synced.receiptAmount).toBe("12.34");
    expect(synced.ocr!.reqId).toBeNull();
    expect(runRefForSubmit(synced)).toBeNull();
    const next = read(c, "q2", { status: "partial", totalCents: 5000, receiptDate: null, merchant: "Other" });
    expect(next.receiptAmount).toBe("50.00");
    expect(next.receiptDate).toBe("");
    expect(next.merchant).toBe("Mine");
    expect(isAutoFilled(next, "receiptDate")).toBe(false);
  });

  it("a failed read of the new photos empties the old auto values; removing every photo empties them at once", () => {
    const c = readCard({ receiptDate: "2026-01-01" });
    const failed = read({ ...c, files: [photo("s9", "999")] }, "q2", { status: "unreadable", totalCents: null, receiptDate: null, merchant: null });
    expect(failed.receiptAmount).toBe("");
    expect(failed.merchant).toBe("");
    expect(failed.receiptDate).toBe("2026-01-01");
    const errored = applyCallError(beginRequest(syncPhotos({ ...c, files: [photo("s9", "999")] }), { reqId: "q3", nowMs: 1, kind: "start" }), "q3");
    expect(errored.receiptAmount).toBe("");
    const none = syncPhotos({ ...c, files: [photo("p1", "5", { contentType: "application/pdf" })] });
    expect([none.receiptAmount, none.merchant, none.receiptDate]).toEqual(["", "", "2026-01-01"]);
    expect(cardsWithAutoValues({ receipts: [none] })).toHaveLength(0);
  });

  it("reordering photos changes nothing", () => {
    const same = readCard();
    const rev = { ...same, files: [...same.files].reverse() };
    expect(syncPhotos(rev)).toBe(rev);
  });
});

describe("device storage and submit", () => {
  it("device storage drops untouched auto-read values (photos are not stored), without OCR bookkeeping; runRef goes to the server form", () => {
    const c = readCard();
    expect(isAutoFilled(c, "receiptAmount")).toBe(true);
    const s = storableReceipt(c);
    expect(s.receiptAmount).toBe("");
    expect(s.ocr).toBeNull();
    const f = { ...emptyForm(), receipts: [c] };
    expect(textOnly(f).receipts[0].receiptAmount).toBe("");
    expect(JSON.stringify(textOnly(f))).not.toContain(RUN);
    expect(toServerForm(f).receipts[0].runRef).toBe(RUN);
    expect(toServerForm(f).receipts[0].files[0]).toEqual({ slotId: "s1" });
    expect(toServerForm({ ...emptyForm(), receipts: [newReceipt()] }).receipts[0].runRef).toBeNull();
  });
  it("device storage keeps typed values next to dropped auto-read ones", () => {
    const c = readCard({ receiptAmount: "12.00", merchant: "Mine" });
    const s = storableReceipt(c);
    expect(s.receiptAmount).toBe("12.00");
    expect(s.merchant).toBe("Mine");
    expect(s.receiptDate).toBe("");
  });
});

describe("polling, texts, ids", () => {
  it("polls at 2, 6, 14, 30 seconds and stops before 45", () => {
    expect([0, 1, 2, 3, 4].map((i) => pollAt(1000, i))).toEqual([3000, 7000, 15000, 31000, null]);
  });

  it("dates are shown unambiguously", () => {
    expect(koreanDateText("2026-03-04")).toBe("2026년 3월 4일");
  });

  it("request ids match the server format", () => {
    const ids = Array.from({ length: 50 }, () => newOcrRequestId("q"));
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(new Set(ids).size).toBe(50);
  });
});

describe("reading indicator and field lock (6.9.1 읽는 동안, I1 20초 잠금)", () => {
  const T0 = 100_000;
  /** Upload of one photo started at T0, finished, start sent at T0 + 3 s. */
  const uploading = () => startLock(card([photo("s1", "1", { status: "uploading", slotId: undefined })]), T0);
  const sentAfterUpload = () =>
    beginRequest(syncPhotos({ ...uploading(), files: [photo("s1", "1")] }), { reqId: "q1", nowMs: T0 + 3000, kind: "start" });

  it("locks from the upload start, through the upload and the read, for at most 20 seconds", () => {
    expect(isOcrBusy(card([photo("s1", "1", { status: "uploading" })]), true, T0)).toBe(false); // no lock started
    expect(isOcrBusy(uploading(), true, T0)).toBe(true);
    const sent = sentAfterUpload();
    expect(isOcrBusy(sent, true, T0 + 3000)).toBe(true);
    expect(isOcrBusy(sent, true, T0 + OCR_LOCK_MS - 1)).toBe(true);
    // 20 s from the UPLOAD start (not from the request): released even without an answer.
    expect(isOcrBusy(sent, true, T0 + OCR_LOCK_MS)).toBe(false);
    expect(isOcrBusy(expireLock(sent, T0 + OCR_LOCK_MS), true, T0)).toBe(false);
    expect(expireLock(sent, T0 + 5000)).toBe(sent); // not yet
  });
  it("releases on the result, a failure, removal, or when the feature is off", () => {
    const sent = sentAfterUpload();
    expect(isOcrBusy(applyResponse(sent, resp("q1")), true, T0 + 4000)).toBe(false);
    expect(isOcrBusy(applyResponse(sent, resp("q1", { status: "unreadable" })), true, T0 + 4000)).toBe(false);
    expect(isOcrBusy(applyResponse(sent, resp("q1", { status: "limited" })), true, T0 + 4000)).toBe(false);
    expect(isOcrBusy(applyResponse(sent, resp("q1", { status: "pending" })), true, T0 + 4000)).toBe(true);
    expect(isOcrBusy(applyCallError(sent, "q1"), true, T0 + 4000)).toBe(false);
    expect(isOcrBusy(releaseLock(sent), true, T0 + 4000)).toBe(false);
    expect(isOcrBusy(sent, false, T0 + 4000)).toBe(false);
  });
  it("each photo set has its own deadline; an answer for the older set does not unlock a newer upload", () => {
    const sent = sentAfterUpload();
    // A second photo starts uploading at T0 + 10 s: new deadline T0 + 30 s.
    const second = startLock({ ...sent, files: [...sent.files, photo("s2", "2", { status: "uploading", slotId: undefined })] }, T0 + 10_000);
    expect(isOcrBusy(second, true, T0 + 25_000)).toBe(true);
    const oldAnswer = applyResponse(second, resp("q1"));
    expect(isOcrBusy(oldAnswer, true, T0 + 12_000)).toBe(true);
    expect(isOcrBusy(oldAnswer, true, T0 + 30_000)).toBe(false);
  });
  it("a late result after the lock ends fills only empty or untouched auto fields", () => {
    const sent = expireLock(sentAfterUpload(), T0 + OCR_LOCK_MS);
    const typed = markManual(sent, { ...sent, merchant: "Typed" });
    const late = applyResponse(typed, resp("q1"));
    expect(late.merchant).toBe("Typed");
    expect(late.receiptAmount).toBe("12.34");
    expect(isAutoFilled(late, "merchant")).toBe(false);
  });
});

describe("warm-up throttle (6.9.3 깨우기)", async () => {
  const { warmOcr, resetWarmThrottle } = await import("./ocrWarm");
  it("pings at most once per 4 minutes, only when available and a draft exists", () => {
    resetWarmThrottle();
    expect(warmOcr("d1", false, 1_000)).toBe(false);
    expect(warmOcr(null, true, 1_000)).toBe(false);
    expect(warmOcr("d1", true, 1_000)).toBe(true);
    expect(warmOcr("d1", true, 1_000 + 60_000)).toBe(false);
    expect(warmOcr("d1", true, 1_000 + 4 * 60_000)).toBe(true);
  });
});
