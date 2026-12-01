// Submitted-value match statistics of the receipt auto-read (design.md 6.9.7 제출값 일치 집계).
//
// Submit side (inside submitClaim / resubmitClaim's commit transaction, optional part):
//   - Every receipt card may carry the runRef of its last auto-read. It is never part of the submission key or the
//     decision signatures (it is not in NormalizedForm). Only a server-format key under THIS draft is used; anything
//     else counts as "no result" for that receipt only.
//   - Read phase: the run docs (deduplicated) and settings/ocr. A run counts only when it is done and its pinned
//     slots + generations equal the receipt's submitted new slots + original upload generations (pipeline.ts
//     uploadGeneration). Then each read field is compared with the submitted value.
//   - Write phase: ocrStatEvents/{claimId}_{round} with counts only (submit month, receipt categories, per-field
//     suggested / matched). No values, no run keys. A read failure throws OcrStatFailure, which the submit recovery
//     treats as technical and commits again without statistics (recovery.ts mode "required").
// Aggregation side: processOcrStatEvent marks the event processed and adds its counts to stats/ocr-{month} in ONE
// transaction (an already processed event does nothing). The trigger runs it on creation; the daily job re-runs it for
// events still unprocessed after 10 minutes; processed events are deleted after 90 days.
import type { DocumentReference, Transaction } from "firebase-admin/firestore";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { REGION } from "../shared/constants";
import { pacificDate } from "../shared/time";
import { normalizeMerchant } from "../shared/merchant";
import { RUN_REF_RE } from "./constants";
import { runRef as runDocRef, type OcrRunDoc } from "./model";
import { ocrSettingsRef, parseOcrSettings } from "./settings";
import { logger } from "firebase-functions/v2";

/**
 * Receipt categories. "off" (켜지 않음, 1.14) = the feature was disabled (settings/ocr.enabled false) at submit and
 * the receipt carries no runRef. It no longer depends on a per-draft consent record.
 */
export const STAT_CATEGORIES = ["off", "noResult", "unreadable", "ok", "partial"] as const;
export type StatCategory = (typeof STAT_CATEGORIES)[number];
export const STAT_FIELDS = ["totalCents", "receiptDate", "merchant"] as const;
export type StatField = (typeof STAT_FIELDS)[number];

export interface FieldCount {
  /** Receipts where the read filled this field (denominator of the match rate). */
  suggested: number;
  /** Of those, receipts whose submitted value equals the read value. */
  matched: number;
}

export interface OcrStatCounts {
  receipts: number;
  categories: Record<StatCategory, number>;
  fields: Record<StatField, FieldCount>;
}

/** ocrStatEvents/{claimId}_{round}: counts only (no values, no run keys). */
export interface OcrStatEventDoc extends OcrStatCounts {
  /** Pacific submit month (YYYY-MM): the stats doc it goes to, whenever it is processed. */
  month: string;
  round: number;
  createdAt: Timestamp;
  processed: boolean;
  processedAt: Timestamp | null;
}

export const OCR_STATS = {
  /** The daily job re-processes events left unprocessed this long. */
  reprocessAfterMs: 10 * 60_000,
  /** Processed events are deleted this long after processing. */
  purgeAfterDays: 90,
} as const;

export const statEventsCol = () => db.collection("ocrStatEvents");
export const statEventRef = (claimId: string, round: number) =>
  statEventsCol().doc(`${claimId}_${round}`) as DocumentReference<OcrStatEventDoc>;
export const ocrStatsRef = (month: string) => db.doc(`stats/ocr-${month}`);

/** Thrown when the optional statistics part of a submit cannot be read: the recovery commits without it. */
export class OcrStatFailure extends Error {
  constructor(readonly cause?: unknown) {
    super("ocr_stats_failed");
    this.name = "OcrStatFailure";
  }
}

// ---------- per-receipt input ----------

export type RunRefInput = { kind: "none" } | { kind: "invalid" } | { kind: "ok"; ref: string };

/** Classify what the screen sent (anything not exactly a server-issued run key is "invalid" = no result). */
export function parseRunRef(v: unknown): RunRefInput {
  if (v === undefined || v === null || v === "") return { kind: "none" };
  return typeof v === "string" && RUN_REF_RE.test(v) ? { kind: "ok", ref: v } : { kind: "invalid" };
}

export interface StatReceipt {
  runRef: RunRefInput;
  /** The receipt's submitted NEW files (upload slots) with the original upload path and pinned generation. */
  slots: { slotId: string; path: string; generation: string }[];
  submitted: { totalCents: number; receiptDate: string; merchant: string | null };
}

const emptyCounts = (): OcrStatCounts => ({
  receipts: 0,
  categories: { off: 0, noResult: 0, unreadable: 0, ok: 0, partial: 0 },
  fields: { totalCents: { suggested: 0, matched: 0 }, receiptDate: { suggested: 0, matched: 0 }, merchant: { suggested: 0, matched: 0 } },
});

const sameMerchant = (read: string, submitted: string | null) => {
  if (submitted === null) return false;
  const clean = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ");
  if (clean(read) === clean(submitted)) return true;
  // Same text after the 6.8 normalisation (case, punctuation) still counts as "submitted as read".
  const a = normalizeMerchant(read);
  return a !== null && a === normalizeMerchant(submitted);
};

/** The run's pinned slots equal the receipt's submitted new slots and their original upload generations. */
export function runMatchesSlots(run: Pick<OcrRunDoc, "slots">, slots: StatReceipt["slots"]): boolean {
  if (!slots.length || run.slots.length !== slots.length) return false;
  const want = new Map(slots.map((s) => [s.slotId, `${s.path}#${s.generation}`]));
  if (want.size !== slots.length) return false;
  return run.slots.every((p) => want.get(p.slotId) === `${p.path}#${String(p.generation)}`);
}

/** Pure counting (exported for unit tests). `runs` maps a run key to its doc (undefined = missing). */
export function countStats(receipts: StatReceipt[], runs: Map<string, OcrRunDoc | undefined>, featureOn: boolean): OcrStatCounts {
  const out = emptyCounts();
  for (const r of receipts) {
    out.receipts++;
    if (r.runRef.kind === "none") {
      out.categories[featureOn ? "noResult" : "off"]++;
      continue;
    }
    const run = r.runRef.kind === "ok" ? runs.get(r.runRef.ref) : undefined;
    if (!run || run.status !== "done" || !runMatchesSlots(run, r.slots)) {
      out.categories.noResult++;
      continue;
    }
    const outcome = run.outcome ?? "unreadable";
    out.categories[outcome]++;
    if (outcome === "unreadable" || !run.result) continue;
    const v = run.result;
    if (v.totalCents !== null) {
      out.fields.totalCents.suggested++;
      if (v.totalCents === r.submitted.totalCents) out.fields.totalCents.matched++;
    }
    if (v.receiptDate !== null) {
      out.fields.receiptDate.suggested++;
      if (v.receiptDate === r.submitted.receiptDate) out.fields.receiptDate.matched++;
    }
    if (v.merchant !== null) {
      out.fields.merchant.suggested++;
      if (sameMerchant(v.merchant, r.submitted.merchant)) out.fields.merchant.matched++;
    }
  }
  return out;
}

export const statMonthOf = (ms: number) => pacificDate(new Date(ms)).slice(0, 7);

/**
 * Read part of the submit statistics (call in the transaction's read phase). Returns `commit` for the write phase.
 * Any read error becomes OcrStatFailure (technical: the recovery commits again without statistics).
 */
export async function prepareOcrStats(tx: Transaction, a: { draftId: string; receipts: StatReceipt[] }) {
  const keys = [...new Set(a.receipts.flatMap((r) => (r.runRef.kind === "ok" ? [r.runRef.ref] : [])))];
  let runs: Map<string, OcrRunDoc | undefined>;
  let featureOn: boolean;
  try {
    const refs = [ocrSettingsRef(), ...keys.map((k) => runDocRef(a.draftId, k) as DocumentReference)];
    const snaps = await tx.getAll(...refs);
    featureOn = parseOcrSettings(snaps[0].data()).enabled;
    runs = new Map(keys.map((k, i) => [k, snaps[i + 1].data() as OcrRunDoc | undefined]));
  } catch (e) {
    throw new OcrStatFailure(e);
  }
  const counts = countStats(a.receipts, runs, featureOn);
  return {
    counts,
    commit(t: Transaction, w: { claimId: string; round: number; now: Timestamp }) {
      const doc: OcrStatEventDoc = {
        ...counts,
        month: statMonthOf(w.now.toMillis()),
        round: w.round,
        createdAt: w.now,
        processed: false,
        processedAt: null,
      };
      t.set(statEventRef(w.claimId, w.round), doc);
    },
  };
}

// ---------- aggregation ----------

/** Add one event to stats/ocr-{month} and mark it processed, in one transaction. Already processed: nothing. */
export async function processOcrStatEvent(eventId: string): Promise<"processed" | "already" | "missing"> {
  const ref = statEventsCol().doc(eventId) as DocumentReference<OcrStatEventDoc>;
  return db.runTransaction(async (tx) => {
    const ev = (await tx.get(ref)).data();
    if (!ev) return "missing";
    if (ev.processed) return "already";
    const inc = (n: number | undefined) => FieldValue.increment(Number(n ?? 0));
    const fields: Record<string, unknown> = {};
    for (const f of STAT_FIELDS) {
      fields[f] = { suggested: inc(ev.fields?.[f]?.suggested), matched: inc(ev.fields?.[f]?.matched) };
    }
    const categories = Object.fromEntries(STAT_CATEGORIES.map((c) => [c, inc(ev.categories?.[c])]));
    const now = Timestamp.now();
    tx.set(
      ocrStatsRef(ev.month),
      { month: ev.month, events: FieldValue.increment(1), receipts: inc(ev.receipts), categories, fields, updatedAt: now },
      { merge: true },
    );
    tx.update(ref, { processed: true, processedAt: now });
    return "processed";
  });
}

/** Daily: events still unprocessed REPROCESS_AFTER after creation (the trigger failed or never ran). */
export async function reprocessOcrStatEvents(nowMs: number) {
  const snap = await statEventsCol().where("processed", "==", false).get();
  const out = { pending: snap.size, processed: 0, skipped: 0, failed: 0 };
  for (const d of snap.docs) {
    const created = (d.get("createdAt") as Timestamp | undefined)?.toMillis() ?? 0;
    if (nowMs - created < OCR_STATS.reprocessAfterMs) {
      out.skipped++;
      continue;
    }
    try {
      if ((await processOcrStatEvent(d.id)) === "processed") out.processed++;
    } catch {
      out.failed++;
    }
  }
  return out;
}

/** Delete processed events 90 days after processing (unprocessed ones are never deleted). */
export async function purgeOcrStatEvents(nowMs: number) {
  const cutoff = Timestamp.fromMillis(nowMs - OCR_STATS.purgeAfterDays * 86400_000);
  const snap = await statEventsCol().where("processedAt", "<=", cutoff).get();
  let deleted = 0;
  for (let i = 0; i < snap.docs.length; i += 400) {
    const b = db.batch();
    const part = snap.docs.slice(i, i + 400).filter((d) => d.get("processed") === true);
    part.forEach((d) => b.delete(d.ref));
    await b.commit();
    deleted += part.length;
  }
  return { deleted };
}

/** Admin view: the last `months` months' match counts (newest first). */
export async function recentOcrStats(nowMs: number, months = 6) {
  const list: string[] = [];
  const [y0, m0] = statMonthOf(nowMs).split("-").map(Number);
  for (let i = 0; i < months; i++) {
    const t = y0 * 12 + (m0 - 1) - i;
    list.push(`${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`);
  }
  const snaps = await db.getAll(...list.map(ocrStatsRef));
  return snaps.map((s, i) => {
    const d = s.data() ?? {};
    const num = (v: unknown) => (typeof v === "number" ? v : 0);
    return {
      month: list[i],
      receipts: num(d.receipts),
      categories: Object.fromEntries(STAT_CATEGORIES.map((c) => [c, num(d.categories?.[c])])) as Record<StatCategory, number>,
      fields: Object.fromEntries(
        STAT_FIELDS.map((f) => [f, { suggested: num(d.fields?.[f]?.suggested), matched: num(d.fields?.[f]?.matched) }]),
      ) as Record<StatField, FieldCount>,
    };
  });
}

export const onOcrStatEventCreated = onDocumentCreated(
  { document: "ocrStatEvents/{eventId}", region: REGION, retry: false },
  async (e) => {
    // A failure here is picked up by the daily re-processing (reprocessOcrStatEvents).
    const r = await processOcrStatEvent(e.params.eventId);
    logger.info("ocr_stats_event", { status: r });
  },
);
