// Receipt auto-read controller for the claim form (design.md 6.9.1 (1.14), 6.9.3 화면 쪽). Network and timers only;
// the rules live in ocrState.ts. Nothing is shown on screen: read values simply appear in empty fields.
//   - When the feature is available (ocrAvailable), a card's photos are read automatically once they finish
//     uploading (once per photo set). No consent call: the server runs in implicit mode (consent gen fixed to 0).
//   - status checks at 2/4/8/16 s; 45 s after the first request they stop. When a pending answer carries retryAfter,
//     one more status check at that time. Never a new paid start by itself after stale / failure.
//   - Returning to the page checks an existing run without starting another read. Failures leave the fields as they are.
//   - Completed results wait while the user is reviewing or editing fields on that receipt.
import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { finishTiming, startTiming } from "../../../lib/performance";
import { ApiError, call } from "./api";
import { ownDupResetAfter, type UiForm, type UiReceipt } from "./formModel";
import {
  POLL_STOP_MS,
  acceptable,
  applyCallError,
  applyResponse,
  beginRequest,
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

function isEditingReceipt(receiptId: string): boolean {
  return (document.activeElement as HTMLElement | null)?.dataset.ocrReceipt === receiptId;
}

function applyOcrUpdate(r: UiReceipt, fn: (r: UiReceipt) => UiReceipt): UiReceipt {
  const next = ownDupResetAfter(r, fn(r));
  return r.duplicateAck && !next.duplicateAck ? { ...next, ocrAckReset: true } : next;
}

export function useReceiptOcr(a: { draftId: string; available: boolean; editing: boolean; form: UiForm; setForm: Dispatch<SetStateAction<UiForm>> }): void {
  const { draftId, available, editing, form, setForm } = a;
  const formRef = useRef(form);
  formRef.current = form;
  const mounted = useRef(true);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const deferred = useRef(new Map<string, (r: UiReceipt) => UiReceipt>());
  const reads = useRef(new Map<string, number>());
  const recoveryChecks = useRef(new Set<string>());
  const wasEditing = useRef(editing);
  const timers = useRef(new Map<string, number[]>());
  const polls = useRef(new Map<string, { startedAt: number; attempt: number; finalCheck: boolean }>());
  const autoStarted = useRef(new Set<string>());
  const requests = useRef(new Map<string, { id: string; attachment: string; sentAt: number }>());
  const lostAnswers = useRef(new Set<string>());

  // Every auto-read change goes through ownDupResetAfter: a changed date/amount/merchant clears [계속 청구] (6.10 처리 흐름 6).
  const update = useCallback(
    (rid: string, fn: (r: UiReceipt) => UiReceipt) =>
      setForm((f) => {
        const previous = f.receipts.find((r) => r.receiptId === rid);
        if (!previous) return f;
        const next = applyOcrUpdate(previous, fn);
        return next === previous ? f : { ...f, receipts: f.receipts.map((r) => r === previous ? next : r) };
      }),
    [setForm],
  );
  const updateAll = useCallback(
    (fn: (r: UiReceipt) => UiReceipt) => setForm((f) => ({ ...f, receipts: f.receipts.map((r) => applyOcrUpdate(r, fn)) })),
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
    if (!r || (kind === "status" && document.visibilityState === "hidden")) return;
    const slotIds = slotIdsToRead(r);
    if (!slotIds.length || r.files.some((file) => file.status === "uploading")) return;
    const photoSet = fingerprintOf(r);
    const attachment = `${photoSet}|${r.attachmentGeneration ?? 0}`;
    const nowMs = Date.now();
    const active = requests.current.get(rid);
    if (active?.attachment === attachment && nowMs - active.sentAt < POLL_STOP_MS) return;
    if (kind === "status" && (deferred.current.has(rid) ||
      (r.ocr?.fp === photoSet && ["ok", "partial", "unreadable", "failed", "discarded", "stale", "disabled", "limited", "expired"].includes(r.ocr.phase)))) return;
    const reqId = newOcrRequestId("q");
    requests.current.set(rid, { id: reqId, attachment, sentAt: nowMs });
    const sameFp = !!r.ocr && r.ocr.fp === photoSet;
    const body =
      kind === "start"
        ? { mode: "start", draftId, slotIds, requestId: reqId, consentGen: 0 }
        : { mode: "status", draftId, slotIds, runRef: sameFp ? r.ocr!.runRef : null, requestId: reqId };

    deferred.current.delete(rid);
    update(rid, (x) => beginRequest(x, { reqId, nowMs, kind }));
    if (kind === "start") {
      clearTimers(rid);
      reads.current.set(rid, startTiming());
      polls.current.set(rid, { startedAt: nowMs, attempt: 0, finalCheck: false });
      later(rid, POLL_STOP_MS, () => update(rid, (x) => markSlow(x, nowMs)));
    }
    // Only the card's latest request may schedule further checks (a late answer for older photos is dropped).
    const current = () => {
      const latest = formRef.current.receipts.find((x) => x.receiptId === rid);
      return latest && acceptable(latest, reqId);
    };
    const applyOrHold = (fn: (receipt: UiReceipt) => UiReceipt) => {
      if (!editingRef.current || isEditingReceipt(rid)) {
        if (current()) deferred.current.set(rid, fn);
      } else {
        update(rid, fn);
      }
    };
    try {
      const resp = await call<SuggestResponse>("suggestReceiptFields", body);
      if (!mounted.current) return;
      if (current()) lostAnswers.current.delete(rid);
      if (resp.status === "pending") update(rid, (x) => applyResponse(x, resp));
      else applyOrHold((x) => applyResponse(x, resp));
      if (resp.status === "pending" && current()) scheduleNextPoll(rid, resp);
    } catch (e) {
      if (!mounted.current || !current()) return;
      const reason = e instanceof ApiError ? e.reason : "network";
      // The answer may be lost: keep checking with status (the server finds the run); never a new start by itself.
      if (LOST.has(reason.replace(/^functions\//, ""))) {
        lostAnswers.current.add(rid);
        scheduleNextPoll(rid, null);
      } else applyOrHold((x) => applyCallError(x, reqId));
    } finally {
      if (requests.current.get(rid)?.id === reqId) requests.current.delete(rid);
    }
  }

  const flushDeferred = useCallback(() => {
    if (!editingRef.current) return;
    for (const [rid, response] of deferred.current) {
      if (isEditingReceipt(rid)) continue;
      deferred.current.delete(rid);
      update(rid, response);
    }
  }, [update]);

  useEffect(() => {
    let pending = 0;
    const onFocusOut = () => {
      window.clearTimeout(pending);
      pending = window.setTimeout(flushDeferred, 0);
    };
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("focusout", onFocusOut);
      window.clearTimeout(pending);
    };
  }, [flushDeferred]);

  function recoverExistingReads() {
    if (!available || !editingRef.current || document.visibilityState === "hidden") return;
    // A completed response held during review or typing is newer than any extra status check.
    const waiting = new Set(deferred.current.keys());
    flushDeferred();
    for (const r of formRef.current.receipts) {
      const ocr = r.ocr;
      if (waiting.has(r.receiptId) || !ocr || !ocr.fp || ocr.fp !== fingerprintOf(r)) continue;
      const tookTooLong = ocr.startedAt !== null && Date.now() - ocr.startedAt >= POLL_STOP_MS;
      if (ocr.phase === "pending" || ocr.phase === "slow" ||
        (ocr.phase === "reading" && (tookTooLong || lostAnswers.current.has(r.receiptId)))) {
        void send(r.receiptId, "status");
      }
    }
  }

  useEffect(() => {
    const resumed = editing && !wasEditing.current;
    wasEditing.current = editing;
    if (resumed) recoverExistingReads();
    // A return to editing can check an existing run once; it never starts a fresh read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, available, flushDeferred]);

  useEffect(() => {
    if (!available) return;
    let pending = 0;
    const onReturn = () => {
      if (document.visibilityState === "hidden") return;
      window.clearTimeout(pending);
      pending = window.setTimeout(recoverExistingReads, 0);
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("pageshow", onReturn);
    window.addEventListener("online", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("pageshow", onReturn);
      window.removeEventListener("online", onReturn);
      window.clearTimeout(pending);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftId, available, flushDeferred]);

  const fpKey = form.receipts.map((r) => `${r.receiptId}:${r.attachmentGeneration ?? 0}=${fingerprintOf(r)}${r.files.some((f) => f.status === "uploading") ? "+" : ""}`).join(",");
  useEffect(() => {
    if (!available) return;
    // Photos added/removed/replaced: stop that card's checks; late answers for the old photos are dropped.
    const moved = formRef.current.receipts.filter((r) => r.ocr && (r.ocr.fp !== fingerprintOf(r) || r.ocr.attachmentGeneration !== (r.attachmentGeneration ?? 0)));
    if (moved.length) {
      moved.forEach((r) => {
        clearTimers(r.receiptId);
        polls.current.delete(r.receiptId);
        deferred.current.delete(r.receiptId);
        reads.current.delete(r.receiptId);
        lostAnswers.current.delete(r.receiptId);
      });
      updateAll(syncPhotos);
    }
    // Read each card's photos once they finished uploading (once per photo set).
    const t = window.setTimeout(() => {
      for (const r of formRef.current.receipts) {
        const fp = fingerprintOf(r);
        if (!fp || r.files.some((f) => f.status === "uploading")) continue;
        const k = `${r.receiptId}|${fp}`;
        if (autoStarted.current.has(k)) {
          const observation = `${k}|${r.attachmentGeneration ?? 0}`;
          if (recoveryChecks.current.has(observation) || r.ocr?.phase !== "idle") continue;
          recoveryChecks.current.add(observation);
          void send(r.receiptId, "status");
        } else {
          autoStarted.current.add(k);
          void send(r.receiptId, "start");
        }
      }
    }, START_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fpKey, available]);

  useEffect(() => {
    for (const r of form.receipts) {
      const started = reads.current.get(r.receiptId);
      if (started === undefined || !r.ocr?.appliedRunRef) continue;
      finishTiming("receipt-ocr", started);
      reads.current.delete(r.receiptId);
    }
  }, [form.receipts]);
}
