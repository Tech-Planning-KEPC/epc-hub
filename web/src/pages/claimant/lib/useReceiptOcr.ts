// Receipt auto-read controller for the claim form (design.md 6.9.1 (1.14), 6.9.3 화면 쪽). Network and timers only;
// the rules live in ocrState.ts. Nothing is shown on screen: read values simply appear in empty fields.
//   - When the feature is available (ocrAvailable), a card's photos are read automatically once they finish
//     uploading (once per photo set). No consent call: the server runs in implicit mode (consent gen fixed to 0).
//   - status checks at 2/4/8/16 s; 45 s after the first request they stop. When a pending answer carries retryAfter,
//     one more status check at that time. Never a new paid start by itself after stale / failure.
//   - Failures leave the fields as they are (empty), silently.
//   - I1: a card's date/merchant/amount lock (set by the form when a photo upload starts) is released here when its
//     20-second deadline passes, even if no answer came.
import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { ApiError, call } from "../../../lib/api";
import { ownDupResetAfter, type UiForm, type UiReceipt } from "./formModel";
import {
  POLL_STOP_MS,
  applyCallError,
  applyResponse,
  beginRequest,
  expireLock,
  fingerprintOf,
  markSlow,
  newOcrRequestId,
  pollAt,
  slotIdsToRead,
  syncPhotos,
  type SuggestResponse,
} from "./ocrState";

/** Call errors after which the answer may have been lost: look it up with status (no new paid call). */
const LOST = new Set(["unavailable", "deadline-exceeded", "internal", "ocr_internal", "network"]);
const START_DEBOUNCE_MS = 800;

export function useReceiptOcr(a: { draftId: string; available: boolean; form: UiForm; setForm: Dispatch<SetStateAction<UiForm>> }): void {
  const { draftId, available, form, setForm } = a;
  const formRef = useRef(form);
  formRef.current = form;
  const mounted = useRef(true);
  const timers = useRef(new Map<string, number[]>());
  const polls = useRef(new Map<string, { startedAt: number; attempt: number; finalCheck: boolean }>());
  const autoStarted = useRef(new Set<string>());

  // Every auto-read change goes through ownDupResetAfter: a changed date/amount/merchant clears [계속 청구] (6.10 처리 흐름 6).
  const update = useCallback(
    (rid: string, fn: (r: UiReceipt) => UiReceipt) =>
      setForm((f) => ({ ...f, receipts: f.receipts.map((r) => (r.receiptId === rid ? ownDupResetAfter(r, fn(r)) : r)) })),
    [setForm],
  );
  const updateAll = useCallback(
    (fn: (r: UiReceipt) => UiReceipt) => setForm((f) => ({ ...f, receipts: f.receipts.map((r) => ownDupResetAfter(r, fn(r))) })),
    [setForm],
  );
  const clearTimers = (rid?: string) => {
    for (const [k, ts] of timers.current) {
      if (rid !== undefined && k !== rid) continue;
      ts.forEach((t) => window.clearTimeout(t));
      timers.current.delete(k);
    }
  };
  const later = (rid: string, ms: number, fn: () => void) => {
    const t = window.setTimeout(() => mounted.current && fn(), Math.max(0, ms));
    timers.current.set(rid, [...(timers.current.get(rid) ?? []), t]);
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimers();
    };
  }, []);

  function scheduleNextPoll(rid: string, resp: SuggestResponse | null) {
    const p = polls.current.get(rid);
    if (!p) return;
    const at = pollAt(p.startedAt, p.attempt);
    if (at !== null) {
      p.attempt++;
      return later(rid, at - Date.now(), () => void send(rid, "status"));
    }
    // Checks stopped (45 s). A pending answer's retryAfter (lease end) gets one more status check.
    if (!p.finalCheck && resp?.status === "pending" && resp.retryAfter) {
      p.finalCheck = true;
      later(rid, resp.retryAfter - Date.now() + 500, () => void send(rid, "status"));
    }
  }

  async function send(rid: string, kind: "start" | "status") {
    const r = formRef.current.receipts.find((x) => x.receiptId === rid);
    if (!r) return;
    const slotIds = slotIdsToRead(r);
    if (!slotIds.length) return;
    const reqId = newOcrRequestId("q");
    const nowMs = Date.now();
    const sameFp = !!r.ocr && r.ocr.fp === fingerprintOf(r);
    const body =
      kind === "start"
        ? { mode: "start", draftId, slotIds, requestId: reqId, consentGen: 0 }
        : { mode: "status", draftId, slotIds, runRef: sameFp ? r.ocr!.runRef : null, requestId: reqId };

    update(rid, (x) => beginRequest(x, { reqId, nowMs, kind }));
    if (kind === "start") {
      clearTimers(rid);
      polls.current.set(rid, { startedAt: nowMs, attempt: 0, finalCheck: false });
      later(rid, POLL_STOP_MS, () => update(rid, (x) => markSlow(x, nowMs)));
    }
    // Only the card's latest request may schedule further checks (a late answer for older photos is dropped).
    const current = () => formRef.current.receipts.find((x) => x.receiptId === rid)?.ocr?.reqId === reqId;
    try {
      const resp = await call<SuggestResponse>("suggestReceiptFields", body);
      if (!mounted.current) return;
      update(rid, (x) => applyResponse(x, resp));
      if (resp.status === "pending" && current()) scheduleNextPoll(rid, resp);
    } catch (e) {
      if (!mounted.current || !current()) return;
      const reason = e instanceof ApiError ? e.reason : "network";
      // The answer may be lost: keep checking with status (the server finds the run); never a new start by itself.
      if (LOST.has(reason)) scheduleNextPoll(rid, null);
      else update(rid, (x) => applyCallError(x, reqId));
    }
  }

  // I1: release each card's input lock at its deadline (the result or a failure usually releases it earlier).
  const lockKey = form.receipts.map((r) => `${r.receiptId}@${r.ocr?.lockUntil ?? ""}`).join(",");
  useEffect(() => {
    const ts: number[] = [];
    for (const r of formRef.current.receipts) {
      const until = r.ocr?.lockUntil;
      if (typeof until !== "number") continue;
      const rid = r.receiptId;
      ts.push(window.setTimeout(() => mounted.current && update(rid, (x) => expireLock(x, Date.now())), Math.max(0, until - Date.now()) + 20));
    }
    return () => ts.forEach((t) => window.clearTimeout(t));
  }, [lockKey, update]);

  const fpKey = form.receipts.map((r) => `${r.receiptId}=${fingerprintOf(r)}${r.files.some((f) => f.status === "uploading") ? "+" : ""}`).join(",");
  useEffect(() => {
    if (!available) return;
    // Photos added/removed/replaced: stop that card's checks; late answers for the old photos are dropped.
    const moved = formRef.current.receipts.filter((r) => r.ocr && r.ocr.fp !== fingerprintOf(r));
    if (moved.length) {
      moved.forEach((r) => {
        clearTimers(r.receiptId);
        polls.current.delete(r.receiptId);
      });
      updateAll(syncPhotos);
    }
    // Read each card's photos once they finished uploading (once per photo set).
    const t = window.setTimeout(() => {
      for (const r of formRef.current.receipts) {
        const fp = fingerprintOf(r);
        if (!fp || r.files.some((f) => f.status === "uploading")) continue;
        const k = `${r.receiptId}|${fp}`;
        if (autoStarted.current.has(k)) continue;
        autoStarted.current.add(k);
        void send(r.receiptId, "start");
      }
    }, START_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fpKey, available]);
}
