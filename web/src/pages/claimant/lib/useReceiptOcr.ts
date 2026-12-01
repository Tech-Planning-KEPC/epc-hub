// Receipt auto-read controller for the claim form (design.md 6.9.1, 6.9.3 화면 쪽). Network and timers only; the
// rules live in ocrState.ts.
//   - Nothing is sent before [켜기] in THIS draft (setOcrConsent with the screen's last consent gen + a request id).
//   - start: right after a card's photos finish uploading while on. Never automatically after stale / no result /
//     failure: [새로 읽기] / [다시 읽기] only (the paid call only comes from a user action).
//   - status checks at 2/4/8/16 s; 45 s after the first request: stop, "아직 읽는 중입니다…". When a pending answer
//     carries retryAfter, one more status check at that time (then [다시 읽기] if canRetry).
//   - Off: new session (late answers dropped), timers stopped, unconfirmed values cleared, then the off request; when
//     it cannot be saved this screen keeps sending nothing, shows the 6.9.1 message and sends the same off again later.
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { ApiError, call } from "../../../lib/api";
import { errorText } from "../../../lib/errors";
import { ownDupResetAfter, type UiForm, type UiReceipt } from "./formModel";
import { rememberOcrOn, rememberedOcrOn } from "./local";
import {
  OCR_NOTICE_VERSION,
  POLL_STOP_MS,
  applyCallError,
  applyResponse,
  beginRequest,
  confirmCard,
  applySuggestion,
  fingerprintOf,
  highlightOn,
  latestConsentGen,
  markSlow,
  newOcrRequestId,
  pollAt,
  slotIdsToRead,
  syncPhotos,
  turnOffCard,
  type OcrField,
  type SuggestResponse,
} from "./ocrState";

interface ConsentResult {
  accepted: boolean;
  reason: "notice_outdated" | "gen_mismatch" | "limited" | null;
  on: boolean;
  consentGen: number;
  noticeVersion: string;
}

const CONSENT_REFUSED: Record<string, string> = {
  notice_outdated: "안내문이 바뀌었습니다. 화면을 새로 고친 뒤 다시 켜 주세요.",
  gen_mismatch: "다른 창에서 설정이 바뀌었습니다. 안내를 확인하고 다시 [켜기]를 눌러 주세요.",
  limited: "지금은 켤 수 없습니다. 잠시 뒤 다시 시도해 주세요. 직접 입력은 그대로 할 수 있습니다.",
};

/** Call errors after which the answer may have been lost: look it up with status (no new paid call). */
const LOST = new Set(["unavailable", "deadline-exceeded", "internal", "ocr_internal", "network"]);
const START_DEBOUNCE_MS = 800;

export interface OcrController {
  /** ocrAvailable from the server (false or missing: the switch is hidden). */
  available: boolean;
  on: boolean;
  /** Show the notice with [켜기] [끄기]. */
  prompt: boolean;
  /** Remembered choice in normal mode: [켜기] is shown first (never turned on by itself). */
  highlight: boolean;
  busy: boolean;
  /** The off request could not be saved yet (this screen sends nothing). */
  offFailed: boolean;
  message: string | null;
  now: number;
  turnOn: () => void;
  turnOff: () => void;
  openPrompt: () => void;
  confirm: (rid: string) => void;
  apply: (rid: string, f: OcrField) => void;
  retry: (rid: string) => void;
  renew: (rid: string) => void;
}

export function useReceiptOcr(a: {
  draftId: string;
  available: boolean;
  publicDevice: boolean;
  form: UiForm;
  setForm: Dispatch<SetStateAction<UiForm>>;
  /** The draft's current consent gen from the server (ocrConsentGen) or from an earlier mount of this form. */
  consentGen?: number;
  /** Every consent gen this screen learns (so the page can seed the next mount). */
  onConsentGen?: (gen: number) => void;
}): OcrController {
  const { draftId, available, publicDevice, form, setForm } = a;
  const formRef = useRef(form);
  formRef.current = form;
  const sessionRef = useRef(0);
  // Seeded from the server's gen so the first [켜기] after a reload/remount is not refused as gen_mismatch. The screen
  // still starts off; a refused [켜기] is never retried by itself (a late on must not override an off).
  const genRef = useRef(latestConsentGen(0, a.consentGen));
  genRef.current = latestConsentGen(genRef.current, a.consentGen);
  const onGenRef = useRef(a.onConsentGen);
  onGenRef.current = a.onConsentGen;
  const learnGen = (g: number) => {
    genRef.current = latestConsentGen(genRef.current, g);
    onGenRef.current?.(genRef.current);
  };
  const onRef = useRef(false);
  const offFailedRef = useRef(false);
  const mounted = useRef(true);
  const timers = useRef(new Map<string, number[]>());
  const polls = useRef(new Map<string, { startedAt: number; attempt: number; finalCheck: boolean }>());
  const autoStarted = useRef(new Set<string>());
  const askedRef = useRef(false);
  const [st, setSt] = useState({ on: false, prompt: false, busy: false, offFailed: false, message: null as string | null, session: 0 });
  const [now, setNow] = useState(() => Date.now());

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

  // ---------- requests ----------

  function scheduleNextPoll(rid: string, session: number, resp: SuggestResponse | null) {
    const p = polls.current.get(rid);
    if (!p || session !== sessionRef.current) return;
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

  function afterResponse(rid: string, session: number, resp: SuggestResponse) {
    if (resp.status === "pending") scheduleNextPoll(rid, session, resp);
    // Re-render when [다시 읽기] becomes visible.
    if (resp.canRetry && resp.retryAfter && resp.retryAfter > Date.now()) later(rid, resp.retryAfter - Date.now() + 50, () => setNow(Date.now()));
  }

  async function send(rid: string, kind: "start" | "retry" | "status") {
    if (!onRef.current || offFailedRef.current) return;
    const r = formRef.current.receipts.find((x) => x.receiptId === rid);
    if (!r) return;
    const slotIds = slotIdsToRead(r);
    if (!slotIds.length) return;
    const session = sessionRef.current;
    const reqId = newOcrRequestId("q");
    const nowMs = Date.now();
    const sameFp = !!r.ocr && r.ocr.fp === fingerprintOf(r);
    let body: Record<string, unknown>;
    if (kind === "start") body = { mode: "start", draftId, slotIds, requestId: reqId, consentGen: genRef.current };
    else if (kind === "retry") {
      if (!sameFp || !r.ocr!.runRef || !r.ocr!.runId) return;
      body = { mode: "retry", draftId, slotIds, runRef: r.ocr!.runRef, retryOfRunId: r.ocr!.runId, retryId: newOcrRequestId("t"), requestId: reqId };
    } else body = { mode: "status", draftId, slotIds, runRef: sameFp ? r.ocr!.runRef : null, requestId: reqId };

    update(rid, (x) => beginRequest(x, { reqId, session, nowMs, kind }));
    if (kind !== "status") {
      clearTimers(rid);
      polls.current.set(rid, { startedAt: nowMs, attempt: 0, finalCheck: false });
      later(rid, POLL_STOP_MS, () => update(rid, (x) => markSlow(x, nowMs)));
    }
    try {
      const resp = await call<SuggestResponse>("suggestReceiptFields", body);
      if (!mounted.current || session !== sessionRef.current) return; // switched off/on meanwhile: dropped
      update(rid, (x) => applyResponse(x, resp, session, sessionRef.current));
      afterResponse(rid, session, resp);
    } catch (e) {
      if (!mounted.current || session !== sessionRef.current) return;
      const reason = e instanceof ApiError ? e.reason : "network";
      if (LOST.has(reason)) {
        // The answer may be lost: keep checking with status (without a runRef the server does the lost-response
        // lookup); never a new start by itself.
        scheduleNextPoll(rid, session, null);
      } else {
        update(rid, (x) => applyCallError(x, reqId, reason));
      }
    }
  }

  // ---------- photos changed / first photo / auto start ----------

  const fpKey = form.receipts.map((r) => `${r.receiptId}=${fingerprintOf(r)}${r.files.some((f) => f.status === "uploading") ? "+" : ""}`).join(",");
  useEffect(() => {
    if (!available) return;
    const rs = formRef.current.receipts;
    // 1. Photos added/removed/replaced: unconfirmed values cleared, confirmed -> 다시 확인 필요; stop that card's checks.
    const moved = rs.filter((r) => r.ocr && r.ocr.fp !== fingerprintOf(r));
    if (moved.length) {
      moved.forEach((r) => {
        clearTimers(r.receiptId);
        polls.current.delete(r.receiptId);
      });
      updateAll(syncPhotos);
    }
    // 2. First photo of this draft on this screen: show the notice once.
    if (!askedRef.current && rs.some((r) => fingerprintOf(r))) {
      askedRef.current = true;
      if (!onRef.current) setSt((s) => ({ ...s, prompt: true }));
    }
    // 3. While on: read the card's photos once they finished uploading (once per photo set and session).
    if (!onRef.current || offFailedRef.current) return;
    const t = window.setTimeout(() => {
      for (const r of formRef.current.receipts) {
        const fp = fingerprintOf(r);
        if (!fp || r.files.some((f) => f.status === "uploading")) continue;
        const k = `${r.receiptId}|${fp}|${sessionRef.current}`;
        if (autoStarted.current.has(k)) continue;
        autoStarted.current.add(k);
        void send(r.receiptId, "start");
      }
    }, START_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fpKey, available, st.session]);

  // ---------- consent ----------

  async function turnOn() {
    if (offFailedRef.current) return;
    setSt((s) => ({ ...s, busy: true, message: null }));
    try {
      const r = await call<ConsentResult>("setOcrConsent", {
        draftId,
        on: true,
        noticeVersion: OCR_NOTICE_VERSION,
        expectedGen: genRef.current,
        requestId: newOcrRequestId("c"),
      });
      learnGen(r.consentGen);
      if (!mounted.current) return;
      if (r.accepted && r.on) {
        onRef.current = true;
        sessionRef.current++;
        if (!publicDevice) rememberOcrOn(OCR_NOTICE_VERSION);
        setSt((s) => ({ ...s, on: true, prompt: false, busy: false, session: sessionRef.current }));
      } else {
        // Refused (a later off, another tab, old notice): stay off and show the notice again.
        setSt((s) => ({ ...s, on: false, prompt: true, busy: false, message: CONSENT_REFUSED[r.reason ?? ""] ?? CONSENT_REFUSED.gen_mismatch }));
      }
    } catch (e) {
      if (!mounted.current) return;
      setSt((s) => ({ ...s, busy: false, message: e instanceof ApiError ? errorText(e.reason, e.message) : "켜지 못했습니다. 직접 입력은 그대로 할 수 있습니다." }));
    }
  }

  async function sendOff(requestId: string, attempt: number) {
    try {
      const r = await call<ConsentResult>("setOcrConsent", { draftId, on: false, noticeVersion: OCR_NOTICE_VERSION, expectedGen: genRef.current, requestId });
      learnGen(r.consentGen);
      offFailedRef.current = false;
      if (mounted.current) setSt((s) => ({ ...s, offFailed: false }));
    } catch {
      offFailedRef.current = true;
      if (!mounted.current) return;
      setSt((s) => ({ ...s, offFailed: true }));
      // The same request id again: the server applies one off at most (6.9.1 같은 요청 ID 재전송).
      if (attempt < 8) later("__off", Math.min(60_000, 3000 * 2 ** attempt), () => void sendOff(requestId, attempt + 1));
    }
  }

  function turnOff() {
    sessionRef.current++;
    onRef.current = false;
    clearTimers();
    polls.current.clear();
    updateAll(turnOffCard);
    setSt((s) => ({ ...s, on: false, prompt: false, message: null, session: sessionRef.current }));
    void sendOff(newOcrRequestId("c"), 0);
  }

  return {
    available,
    on: st.on,
    prompt: st.prompt && available,
    highlight: highlightOn(publicDevice, publicDevice ? null : rememberedOcrOn()),
    busy: st.busy,
    offFailed: st.offFailed,
    message: st.message,
    now,
    turnOn: () => void turnOn(),
    turnOff,
    openPrompt: () => setSt((s) => ({ ...s, prompt: true, message: null })),
    confirm: (rid) => update(rid, confirmCard),
    apply: (rid, f) => update(rid, (r) => applySuggestion(r, f)),
    retry: (rid) => {
      setNow(Date.now());
      void send(rid, "retry");
    },
    renew: (rid) => void send(rid, "start"),
  };
}
