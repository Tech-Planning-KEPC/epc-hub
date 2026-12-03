// suggestReceiptFields (design.md 6.9.3). Modes:
//   start  : run key result if any; otherwise reserve a new run (quota) and read it once.
//   status : read-only (run doc; no Storage, no model, no usage counters); only the status entry limit is counted.
//   retry  : only for an existing run of this key whose runId is retryOfRunId and which the state table says may
//            be retried (retryCount < 2); a known retryId returns the current state.
// start/retry order: entry limit -> ownership/path reads -> object metadata (pin generations) -> reservation tx
// (common check, run key, quota, run doc) -> image prep -> send-approval tx -> ocrInfer -> result-commit tx.
// The terminal status of a run doc is written only by that run (its runId). Nothing is logged except fixed codes,
// counts and timings (6.9.6).
import { z } from "zod";
import type { CallableRequest } from "firebase-functions/v2/https";
import { bucket, db, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { clientIp, requireAnonymous } from "../lib/session";
import { invalid, precondition } from "../lib/errors";
import { randomId } from "../lib/links";
import { checkDraft, draftIdSchema, draftRef, slotsCol } from "../claimant/drafts";
import { slotIdSchema } from "../claimant/slots";
import type { DraftDoc, SlotDoc } from "../claimant/types";
import { OCR_LIMITS, RUN_REF_RE } from "./constants";
import {
  bare,
  consentRef,
  ocrCol,
  response,
  runKeyOf,
  runRef as runDocRef,
  runState,
  slotSetKeyOf,
  warmRef,
  specHashOf,
  type CurrentSpec,
  type OcrRunDoc,
  type PinnedSlot,
  type SuggestResponse,
} from "./model";
import { consentGenOf, consentOk, draftOk, gateCheck, readGate, slotsOk, type GateSnapshot } from "./gate";
import { hitEntryLimit, prepareUsage } from "./quota";
import { getOcrSettings, getOcrSettingsInTx, implicitConsent, ocrUsableByScreens } from "./settings";
import { PrepError, preloadImageLib, prepareImages } from "./prep";
import { inferClient, inferConfigured } from "./inferClient";
import { validateResult, type InferFields } from "./validate";
import type { InferBody } from "./infer";
import { ocrRequestIdSchema } from "./consent";
import { guarded, ocrLog, sizeKbBucket } from "./log";
import {
  TXN_MATCH_KEY,
  effectiveTxnMode,
  hashTxn,
  normalizeTxn,
  readTxnSettings,
  txnKey,
  txnModeAllows,
  txnServerDoc,
  type TxnHashed,
} from "../lib/txnMatch";

const slotIds = z.array(slotIdSchema).min(1).max(OCR_LIMITS.slotsPerRun);
const runRefSchema = z.string().regex(RUN_REF_RE);
const runIdSchema = z.string().regex(/^u_[A-Za-z0-9_-]{8,40}$/);

export const suggestSchema = z.discriminatedUnion("mode", [
  // consentGen: the screen's consent generation. Only used in explicit consent mode (missing there = stale); ignored in
  // implicit mode (1.14 default), where the screen may leave it out.
  z.object({ mode: z.literal("start"), draftId: draftIdSchema, slotIds, requestId: ocrRequestIdSchema, consentGen: z.number().int().min(0).optional() }),
  z.object({ mode: z.literal("status"), draftId: draftIdSchema, slotIds, runRef: runRefSchema.nullable().optional(), requestId: ocrRequestIdSchema.optional() }),
  // Warm-up (6.9.3 깨우기): wakes this function and ocrInfer before the first photo. No Storage, model or usage counters.
  z.object({ mode: z.literal("warm"), draftId: draftIdSchema }),
  z.object({
    mode: z.literal("retry"),
    draftId: draftIdSchema,
    slotIds,
    runRef: runRefSchema,
    retryOfRunId: runIdSchema,
    retryId: ocrRequestIdSchema,
    requestId: ocrRequestIdSchema,
  }),
]);
export type SuggestInput = z.infer<typeof suggestSchema>;

/** Same refusal for a slot that does not exist, is someone else's, released or expired: no existence leak. */
const slotUnavailable = (): never => precondition("ocr_slot_unavailable");

/** Draft errors keep the usual claimant reasons; then the OCR-specific state (open, unlocked). */
function assertDraft(d: DraftDoc | undefined, uid: string, draftId: string, nowMs: number): DraftDoc {
  const doc = checkDraft({ data: () => d, id: draftId } as any, uid, ["new", "revision"]);
  if (doc.status !== "open") precondition("draft_submitted");
  if (!draftOk(doc, uid, nowMs)) precondition("submit_in_progress");
  return doc;
}

function assertDistinct(ids: string[]) {
  if (new Set(ids).size !== ids.length) invalid("ocr_duplicate_slot");
}

const currentSpec = (snap: Pick<GateSnapshot, "settings" | "consent">): CurrentSpec => ({
  settingsGen: snap.settings.generation,
  consentGen: consentGenOf(snap),
  specHash: specHashOf(snap.settings),
});

// ---------- status (read only) ----------

export async function statusMode(uid: string, ip: string, data: Extract<SuggestInput, { mode: "status" }>, nowMs = Date.now()): Promise<SuggestResponse> {
  const reqId = data.requestId ?? null;
  if (!(await hitEntryLimit("status", uid, ip, nowMs))) return bare(reqId, "limited");
  assertDistinct(data.slotIds);
  const [draftSnap, consentSnap, settings, ...slotSnaps] = await Promise.all([
    draftRef(data.draftId).get(),
    consentRef(data.draftId).get(),
    getOcrSettings(),
    ...data.slotIds.map((id) => slotsCol(data.draftId).doc(id).get()),
  ]);
  const snap: GateSnapshot = { draft: draftSnap.data(), consent: consentSnap.data(), settings, slots: slotSnaps.map((s) => s.data() as SlotDoc | undefined) };
  assertDraft(snap.draft, uid, data.draftId, nowMs);
  if (!slotsOk(snap, { uid, draftId: data.draftId, slotIds: data.slotIds, nowMs, pins: null })) slotUnavailable();
  if (!settings.enabled) return bare(reqId, "disabled");
  if (!implicitConsent(settings) && !consentOk(snap.consent, null)) return bare(reqId, "stale");
  const cur = currentSpec(snap);
  const paths = snap.slots.map((s) => s!.path);
  const setKey = slotSetKeyOf(paths);
  let key: string | null = null;
  let run: OcrRunDoc | undefined;
  if (data.runRef) {
    key = data.runRef;
    run = (await runDocRef(data.draftId, key).get()).data();
    // Only a run of exactly these slots (same draft, same paths). Open slots keep their pinned generation (invariant).
    if (run && (run.slotSetKey !== setKey || !sameSlots(run, data.slotIds, paths))) run = undefined;
  } else {
    // Lost first response: newest run of this slot set under the CURRENT consent/settings gen and spec.
    const q = await ocrCol(data.draftId)
      .where("slotSetKey", "==", setKey)
      .where("consentGen", "==", cur.consentGen)
      .where("settingsGen", "==", cur.settingsGen)
      .where("specHash", "==", cur.specHash)
      .orderBy("startedAt", "desc")
      .orderBy("runId", "asc")
      .limit(1)
      .get();
    if (!q.empty) {
      key = q.docs[0].id;
      run = q.docs[0].data() as OcrRunDoc;
      if (!sameSlots(run, data.slotIds, paths)) run = undefined;
    }
  }
  // No result: "stale" without values; the screen never auto-starts (6.9.3).
  if (!run) return bare(reqId, "stale");
  const st = runState(run, cur, nowMs);
  if (st.status === "stale") return bare(reqId, "stale", key);
  return response(reqId, key, run, st);
}

function sameSlots(run: OcrRunDoc, ids: string[], paths: string[]): boolean {
  if (run.slots.length !== ids.length) return false;
  const want = new Map(ids.map((id, i) => [id, paths[i]]));
  return run.slots.every((p) => want.get(p.slotId) === p.path);
}

// ---------- start / retry ----------

type Reservation =
  | { kind: "respond"; resp: SuggestResponse }
  | { kind: "run"; key: string; run: OcrRunDoc };

async function pinObjects(slots: (SlotDoc & { slotId: string })[]): Promise<PinnedSlot[]> {
  const pins: PinnedSlot[] = [];
  for (const s of slots) {
    let meta: Record<string, any>;
    try {
      [meta] = await bucket().file(s.path).getMetadata();
    } catch {
      return slotUnavailable();
    }
    const size = Number(meta.size ?? 0);
    const type = String(meta.contentType ?? "");
    if (!size || size > s.maxBytes || !s.allowedTypes.includes(type) || type === "application/pdf") slotUnavailable();
    pins.push({ slotId: s.slotId, path: s.path, generation: String(meta.generation) });
  }
  return pins;
}

async function reserve(
  uid: string,
  ip: string,
  data: Extract<SuggestInput, { mode: "start" | "retry" }>,
  pins: PinnedSlot[],
  nowMs: number,
): Promise<Reservation> {
  const reqId = data.requestId;
  return db.runTransaction(async (tx) => {
    const snap = await readGate(tx, data.draftId, data.slotIds);
    const fail = gateCheck(snap, {
      uid,
      draftId: data.draftId,
      slotIds: data.slotIds,
      nowMs,
      pins,
      // -1 never matches a consent record: an explicit-mode start without the screen's gen is stale.
      consentGen: data.mode === "start" ? data.consentGen ?? -1 : null,
      settingsGen: null,
      specHash: null,
    });
    if (fail === "draft") assertDraft(snap.draft, uid, data.draftId, nowMs);
    if (fail === "slot") slotUnavailable();
    if (fail === "disabled") return { kind: "respond", resp: bare(reqId, "disabled") };
    if (fail) return { kind: "respond", resp: bare(reqId, "stale") };
    const cur = currentSpec(snap);
    const key = runKeyOf(pins, snap.settings, cur.consentGen);
    const ref = runDocRef(data.draftId, key);
    const run = (await tx.get(ref)).data();
    const usage = await prepareUsage(tx, { draftId: data.draftId, uid, ip, nowMs, settings: snap.settings });

    let retryCount = 0;
    let retries: OcrRunDoc["retries"] = [];
    const runId = `u_${randomId(16)}`;
    if (data.mode === "start") {
      // An existing run of this key answers (done -> result, running -> pending, failed/discarded/expired ->
      // that state with retry info). A new run is made only when there is none.
      if (run) return { kind: "respond", resp: response(reqId, key, run, runState(run, cur, nowMs)) };
    } else {
      // The settings, consent or spec changed since that run: another key now.
      if (data.runRef !== key) return { kind: "respond", resp: bare(reqId, "stale") };
      if (!run) precondition("ocr_retry_not_allowed");
      if (run.retries.some((r) => r.retryId === data.retryId)) {
        return { kind: "respond", resp: response(reqId, key, run, runState(run, cur, nowMs)) };
      }
      if (run.runId !== data.retryOfRunId) precondition("ocr_retry_not_allowed");
      if (!runState(run, cur, nowMs).canRetry) precondition("ocr_retry_not_allowed");
      retryCount = run.retryCount + 1;
      retries = [...run.retries, { retryId: data.retryId, runId }].slice(-OCR_LIMITS.maxRetries);
    }
    if (!usage.ok) return { kind: "respond", resp: bare(reqId, "limited") };
    const doc: OcrRunDoc = {
      status: "running",
      runId,
      leaseUntil: Timestamp.fromMillis(nowMs + OCR_LIMITS.leaseMs),
      slotSetKey: slotSetKeyOf(pins.map((p) => p.path)),
      specHash: cur.specHash,
      slots: pins,
      settingsGen: cur.settingsGen,
      consentGen: cur.consentGen,
      modelId: String(snap.settings.model),
      retryCount,
      retries,
      startedAt: Timestamp.fromMillis(nowMs),
      outcome: null,
      result: null,
      latencyMs: null,
      inputTokens: null,
      outputTokens: null,
      doneAt: null,
      endCode: null,
    };
    tx.set(ref, doc);
    usage.commit(tx);
    return { kind: "run", key, run: doc };
  });
}

type RunEnd =
  | {
      kind: "done";
      outcome: "ok" | "partial" | "unreadable";
      values: OcrRunDoc["result"];
      latencyMs: number;
      inputTokens: number;
      outputTokens: number;
      /** 1.17: asked for transaction info; `txn` = its HMACs (never plain values), null = nothing to store. */
      txnAsked?: boolean;
      txn?: TxnHashed | null;
    }
  | { kind: "failed"; code: string };

/** Common check for an existing run (approval and commit), from the run's own pinned values. */
async function gateForRun(tx: FirebaseFirestore.Transaction, uid: string, draftId: string, key: string, mine: OcrRunDoc, nowMs: number) {
  const ids = mine.slots.map((p) => p.slotId);
  const snap = await readGate(tx, draftId, ids);
  const doc = (await tx.get(runDocRef(draftId, key))).data();
  const fail = gateCheck(snap, {
    uid,
    draftId,
    slotIds: ids,
    nowMs,
    pins: mine.slots,
    consentGen: mine.consentGen,
    settingsGen: mine.settingsGen,
    specHash: mine.specHash,
    run: { doc, runId: mine.runId },
  });
  return { snap, doc, fail };
}

/** Send approval (6.9.3 step 6): short, read-only. */
async function approve(uid: string, draftId: string, key: string, mine: OcrRunDoc, nowMs: number): Promise<"ok" | "gate" | "lease"> {
  return db.runTransaction(
    async (tx) => {
      const { doc, fail } = await gateForRun(tx, uid, draftId, key, mine, nowMs);
      if (fail) return "gate";
      if (doc!.leaseUntil.toMillis() - nowMs < OCR_LIMITS.approvalLeaseLeftMs) return "lease";
      return "ok";
    },
    { readOnly: true },
  );
}

/**
 * Result commit (6.9.3 step 8). Draft gone/cleaning, run gone or another runId -> write nothing ("discarded" only).
 * Our run: common check passes (lease may be over) -> done/failed; otherwise -> discarded.
 */
async function finish(uid: string, draftId: string, key: string, mine: OcrRunDoc, end: RunEnd, reqId: string): Promise<SuggestResponse> {
  return db.runTransaction(async (tx) => {
    const nowMs = Date.now();
    const [{ snap, doc, fail }, txnSettings] = await Promise.all([gateForRun(tx, uid, draftId, key, mine, nowMs), readTxnSettings(tx)]);
    if (!snap.draft || snap.draft.status === "cleaning" || !doc || doc.runId !== mine.runId) return bare(reqId, "discarded");
    const at = Timestamp.fromMillis(nowMs);
    let next: OcrRunDoc;
    if (fail) next = { ...doc, status: "discarded", endCode: `gate_${fail}`, doneAt: at };
    else if (end.kind === "failed") next = { ...doc, status: "failed", endCode: end.code, doneAt: at };
    else
      next = {
        ...doc,
        status: "done",
        outcome: end.outcome,
        result: end.values,
        latencyMs: end.latencyMs,
        inputTokens: end.inputTokens,
        outputTokens: end.outputTokens,
        doneAt: at,
        endCode: null,
      };
    delete next.txnServer;
    delete next.txnAsked;
    if (next.status === "done" && end.kind === "done" && end.txnAsked) {
      next.txnAsked = true;
      // 30th review F3: mode and pilot scope re-read right before storing; off / out of scope -> discarded.
      const mode = effectiveTxnMode(txnSettings, nowMs);
      if (end.txn && mode !== "off" && txnModeAllows(mode, "store")) next.txnServer = txnServerDoc(end.txn, mode, at);
    }
    tx.set(runDocRef(draftId, key), next);
    if (next.status === "discarded") {
      const st = runState(next, currentSpec(snap), nowMs);
      return st.status === "stale" ? bare(reqId, "discarded", key) : response(reqId, key, next, st);
    }
    return response(reqId, key, next, runState(next, currentSpec(snap), nowMs));
  });
}

async function execute(uid: string, draftId: string, key: string, mine: OcrRunDoc, reqId: string, deadlineMs: number, tm: { t0: number; checksMs: number; pinMs: number; reserveMs: number } = { t0: Date.now(), checksMs: 0, pinMs: 0, reserveMs: 0 }): Promise<SuggestResponse> {
  let images: Buffer[];
  const tPrep = Date.now();
  try {
    images = await prepareImages(mine.slots, deadlineMs - OCR_LIMITS.commitReserveMs - OCR_LIMITS.inferMinLeftMs);
  } catch (e) {
    const code = e instanceof PrepError ? `prep_${e.code}` : "prep_internal";
    ocrLog("ocr_error", { code, images: mine.slots.length });
    return finish(uid, draftId, key, mine, { kind: "failed", code }, reqId);
  }
  const prepMs = Date.now() - tPrep;
  const approvedAt = Date.now();
  // 1.17: transaction info is asked for only if txnMatch (+ pilot scope) allows it right now and the key exists.
  const [verdict, askTxn] = await Promise.all([approve(uid, draftId, key, mine, approvedAt), txnAskNow(approvedAt)]);
  const approveMs = Date.now() - approvedAt;
  if (verdict === "gate") return finish(uid, draftId, key, mine, { kind: "failed", code: "not_approved" }, reqId);
  if (verdict === "lease") return finish(uid, draftId, key, mine, { kind: "failed", code: "lease_short" }, reqId);
  const timeoutMs = Math.min(OCR_LIMITS.inferMaxMs, deadlineMs - Date.now() - OCR_LIMITS.commitReserveMs);
  if (timeoutMs < OCR_LIMITS.inferMinLeftMs) return finish(uid, draftId, key, mine, { kind: "failed", code: "timeout" }, reqId);
  // Sent from here on: a request that left cannot be recalled (6.9.3 step 6).
  const body: InferBody = { modelId: mine.modelId, deadlineAt: Date.now() + timeoutMs, images: images.map((b) => b.toString("base64")) };
  if (askTxn) body.txn = true;
  const t0 = Date.now();
  let res;
  try {
    res = await inferClient().infer(body, timeoutMs);
  } catch {
    res = { code: "internal" as const, usage: { inputTokens: 0, outputTokens: 0, latencyMs: Date.now() - t0 } };
  }
  const latencyMs = Date.now() - t0;
  let end: RunEnd;
  if (res.code === "ok" && res.result) {
    const v = validateResult(res.result, Date.now());
    end = { kind: "done", outcome: v.outcome, values: v.values, latencyMs, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens };
    if (askTxn) end = { ...end, txnAsked: true, txn: txnHashes(res.result) };
  } else if (res.code === "bad_response" || res.code === "ok") {
    // The model saw the photo but gave nothing usable: same photo, same result -> no retry button.
    // Not a normal end: transaction info is dropped too (6.8 구현 확인).
    end = { kind: "done", outcome: "unreadable", values: { totalCents: null, receiptDate: null, merchant: null }, latencyMs, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, txnAsked: askTxn, txn: null };
  } else {
    end = { kind: "failed", code: `infer_${res.code}` };
  }
  const tFinish = Date.now();
  const out = await finish(uid, draftId, key, mine, end, reqId);
  ocrLog("ocr_run", { status: out.status, latencyMs, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, images: images.length });
  // Stage timings (numbers only) to find where the wait goes.
  ocrLog("ocr_timing", {
    totalMs: Date.now() - tm.t0,
    checksMs: tm.checksMs,
    pinMs: tm.pinMs,
    reserveMs: tm.reserveMs,
    prepMs,
    approveMs,
    inferMs: latencyMs,
    finishMs: Date.now() - tFinish,
    images: images.length,
    sizeKbBucket: sizeKbBucket(images.reduce((n, b) => n + b.length, 0)),
  });
  return out;
}

/** Checkpoint before sending (30th review F3): mode + pilot scope now, and a configured key. */
async function txnAskNow(nowMs: number): Promise<boolean> {
  try {
    const mode = effectiveTxnMode(await readTxnSettings(), nowMs);
    if (!txnModeAllows(mode, "extract")) return false;
    if (!txnKey()) {
      ocrLog("ocr_error", { code: "txn_no_key" });
      return false;
    }
    return true;
  } catch {
    return false; // never block the auto-read on this
  }
}

/**
 * 6.9.5 rows for the transaction fields, then HMAC at once. The plain values live only inside this call; only the
 * HMACs leave it. multipleReceipts empties everything (normalizeTxn).
 */
function txnHashes(r: InferFields): TxnHashed | null {
  const key = txnKey();
  if (!key) return null;
  const plain = normalizeTxn(r, { multipleReceipts: r.multipleReceipts, otherStrings: [r.totalAmount, r.currency, r.date, r.merchant] });
  return hashTxn(plain, key);
}

export async function startOrRetry(uid: string, ip: string, data: Extract<SuggestInput, { mode: "start" | "retry" }>, t0 = Date.now()): Promise<SuggestResponse> {
  const deadlineMs = t0 + OCR_LIMITS.callMs;
  const reqId = data.requestId;
  // 1. entry limit (before Storage and the model).
  if (!(await hitEntryLimit("start", uid, ip, t0))) return bare(reqId, "limited");
  assertDistinct(data.slotIds);
  // 2. ownership and paths (Firestore reads). Paths come from the slot docs.
  const [draftSnap, ...slotSnaps] = await Promise.all([
    draftRef(data.draftId).get(),
    ...data.slotIds.map((id) => slotsCol(data.draftId).doc(id).get()),
  ]);
  const nowMs = Date.now();
  assertDraft(draftSnap.data(), uid, data.draftId, nowMs);
  const slots = slotSnaps.map((s) => s.data() as SlotDoc | undefined);
  if (!slotsOk({ slots }, { uid, draftId: data.draftId, slotIds: data.slotIds, nowMs, pins: null })) slotUnavailable();
  if (slots.some((s) => s!.allowedTypes.includes("application/pdf"))) precondition("ocr_pdf_unsupported");
  // Cheap early answers before touching Storage (the reservation re-checks everything).
  const settings = await getOcrSettings();
  if (!settings.enabled) return bare(reqId, "disabled");
  // Deployed without OCR_INFER_URL: every call would fail after spending quota. Refuse before the reservation.
  if (!inferConfigured()) {
    ocrLog("ocr_error", { code: "infer_not_configured" });
    return bare(reqId, "disabled");
  }
  // 3. object metadata: pin the generations.
  const pins = await pinObjects(slots.map((s, i) => ({ ...s!, slotId: data.slotIds[i] })));
  // 4. reservation (one transaction, no Storage). Image prep and the model call happen once, after the commit.
  const tPinned = Date.now();
  const r = await reserve(uid, ip, data, pins, Date.now());
  if (r.kind === "respond") return r.resp;
  return execute(uid, data.draftId, r.key, r.run, reqId, deadlineMs, { t0, checksMs: nowMs - t0, pinMs: tPinned - nowMs, reserveMs: Date.now() - tPinned });
}

export type WarmCode = "warmed" | "coalesced" | "limited" | "not_available" | "no_draft";

/**
 * Warm-up (6.9.3 깨우기, 22nd review I3). Order: entry limit (App Check is enforced by the callable) -> one
 * transaction that checks the caller's own open new/revision draft and the feature, and claims the draft's warm slot
 * -> a no-op ping to ocrInfer (no Storage, model or usage counters). At most one real ping per draft per
 * warmCoalesceMs; a request inside the window answers {warm:true} at once. Logs carry time, result code only.
 */
export async function warmMode(uid: string, ip: string, draftId: string, nowMs = Date.now()): Promise<{ warm: boolean }> {
  const t0 = Date.now();
  const done = (code: WarmCode, warm: boolean) => {
    ocrLog("ocr_warm", { code, totalMs: Date.now() - t0 });
    return { warm };
  };
  if (!(await hitEntryLimit("warm", uid, ip, nowMs))) return done("limited", false);
  if (!inferConfigured()) return done("not_available", false);
  const claim = await db.runTransaction(async (tx): Promise<WarmCode> => {
    const [draftSnap, settings, warmSnap] = await Promise.all([tx.get(draftRef(draftId)), getOcrSettingsInTx(tx), tx.get(warmRef(draftId))]);
    // Only the caller's own open new/revision draft ("lookup" and every other kind are refused), unlocked, unexpired.
    if (!draftOk(draftSnap.data() as DraftDoc | undefined, uid, nowMs)) return "no_draft";
    if (!ocrUsableByScreens(settings)) return "not_available";
    const last = warmSnap.data()?.lastWarmAt?.toMillis() ?? 0;
    if (last && nowMs - last < OCR_LIMITS.warmCoalesceMs && last <= nowMs) return "coalesced";
    tx.set(warmRef(draftId), { lastWarmAt: Timestamp.fromMillis(nowMs) });
    return "warmed";
  });
  if (claim === "coalesced") return done("coalesced", true);
  if (claim !== "warmed") return done(claim, false);
  await Promise.all([inferClient().warm?.(5000), preloadImageLib().catch(() => undefined)]);
  return done("warmed", true);
}

export async function suggest(req: CallableRequest, data: SuggestInput): Promise<SuggestResponse | { warm: boolean }> {
  const t0 = Date.now();
  const { uid } = requireAnonymous(req);
  const ip = clientIp(req);
  if (data.mode === "warm") return guarded(() => warmMode(uid, ip, data.draftId, t0));
  if (data.mode === "status") return guarded(() => statusMode(uid, ip, data, t0));
  return guarded(() => startOrRetry(uid, ip, data, t0));
}

export const SUGGEST_OPTIONS = {
  enforceAppCheck: true,
  // 1.17: only the transaction-match key (HMAC of transaction info); not the link signing key.
  secrets: [TXN_MATCH_KEY],
  memory: "1GiB" as const,
  maxInstances: 5,
  concurrency: 4,
  cpu: 1,
  timeoutSeconds: 60,
};

export const suggestReceiptFieldsDef = defineCallable({ schema: suggestSchema, options: SUGGEST_OPTIONS }, async (data, req) => suggest(req, data));
