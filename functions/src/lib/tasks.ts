// Intents and Cloud Tasks (design.md 7.5, 7.5.1 A/B).
//
// A state change that needs a later run writes an `intent` on its document in the SAME transaction:
//   intent = { kind, gen, runAt, leaseId, scheduledAt }   and   intentGen = gen (monotonic, never reset)
// Only after the transaction commits is the Cloud Task enqueued (task-queue functions, firebase-admin
// getFunctions().taskQueue). The task id is `{docId}-{kind}-{gen}`, so the same intent is never enqueued twice.
// An executor works only when the document still carries the same kind + gen (+ leaseId); otherwise it does nothing.
// A missing or failed enqueue is visible as a leftover intent; nightlySweep picks up every intent whose runAt passed.
//
// Queues (= task-queue function names): mailRetry (mail_send, lease_check), redirectMoves (redirect_resume),
// cleanupContinue (cleanup continuation; no intent doc, the date doc is the record).
import { createHash } from "node:crypto";
import type { DocumentReference } from "firebase-admin/firestore";
import { getFunctions } from "firebase-admin/functions";
import { logger } from "firebase-functions/v2";
import { REGION } from "../shared/constants";
import { pacificDate } from "../shared/time";
import { db, FieldValue, Timestamp } from "./firebase";
import { raiseAlert } from "./opsAlert";

export type IntentKind = "mail_send" | "lease_check" | "redirect_resume";

export interface Intent {
  kind: IntentKind;
  gen: number;
  runAt: Timestamp;
  leaseId: string | null;
  scheduledAt: Timestamp | null;
}

export const QUEUE = { mail: "mailRetry", redirect: "redirectMoves", cleanup: "cleanupContinue" } as const;
export type QueueName = (typeof QUEUE)[keyof typeof QUEUE];

/** More enqueue failures than this in one Pacific day → alert (7.5.1 C). */
export const ENQUEUE_FAILURE_ALERT_THRESHOLD = 10;

export interface EnqueueOpts {
  id: string;
  /** Omitted or in the past = run as soon as possible. */
  scheduleTime?: Date;
}

export interface TaskEnqueuer {
  enqueue(queue: QueueName, payload: Record<string, unknown>, opts: EnqueueOpts): Promise<void>;
}

/** Thrown by enqueuers when the task id was used before (Cloud Tasks remembers ids up to ~24h after deletion). */
export class TaskAlreadyExistsError extends Error {
  constructor(id: string) {
    super(`task ${id} already exists`);
  }
}

export const isAlreadyExists = (e: unknown) =>
  e instanceof TaskAlreadyExistsError || /already-exists|already exists|ALREADY_EXISTS/i.test(String((e as any)?.code ?? "") + " " + String((e as any)?.message ?? ""));

/** Cloud Tasks are reachable: deployed, or an emulator suite that runs the Cloud Tasks emulator. */
function tasksAvailable(): boolean {
  const emulated = !!process.env.FIRESTORE_EMULATOR_HOST || process.env.FUNCTIONS_EMULATOR === "true";
  return !emulated || !!process.env.CLOUD_TASKS_EMULATOR_HOST;
}

const adminEnqueuer: TaskEnqueuer = {
  async enqueue(queue, payload, opts) {
    const q = getFunctions().taskQueue(`locations/${REGION}/functions/${queue}`);
    const at = opts.scheduleTime && opts.scheduleTime.getTime() > Date.now() + 1000 ? opts.scheduleTime : undefined;
    try {
      await q.enqueue(payload, { id: opts.id, ...(at ? { scheduleTime: at } : {}) });
    } catch (e) {
      if (isAlreadyExists(e)) throw new TaskAlreadyExistsError(opts.id);
      throw e;
    }
  },
};

let enqueuer: TaskEnqueuer | null = null;

/** Test hook: replace the enqueuer (null restores the default). */
export function setTaskEnqueuer(e: TaskEnqueuer | null) {
  enqueuer = e;
}

const currentEnqueuer = (): TaskEnqueuer | null => enqueuer ?? (tasksAvailable() ? adminEnqueuer : null);

/** Cloud Tasks ids allow [A-Za-z0-9_-] only, up to 500 chars. Doc ids with other chars get a hashed form. */
export function taskIdFor(docId: string, kind: string, gen: number | string): string {
  const safe = /^[A-Za-z0-9_-]{1,200}$/.test(docId)
    ? docId
    : `${docId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80)}_${createHash("sha256").update(docId).digest("hex").slice(0, 24)}`;
  return `${safe}-${kind}-${gen}`;
}

/** Fields that set a new intent (call inside the state-change transaction). */
export function newIntent(prevGen: unknown, kind: IntentKind, runAtMs: number, leaseId: string | null = null): { intentGen: number; intent: Intent } {
  const gen = (typeof prevGen === "number" && Number.isFinite(prevGen) ? prevGen : 0) + 1;
  return { intentGen: gen, intent: { kind, gen, runAt: Timestamp.fromMillis(runAtMs), leaseId, scheduledAt: null } };
}

/** The intent stored on a doc, if any. */
export function intentOf(data: Record<string, any> | undefined): Intent | null {
  const i = data?.intent;
  if (!i || typeof i.gen !== "number" || typeof i.kind !== "string") return null;
  return i as Intent;
}

/** Does the doc still carry this exact intent (kind + gen, and leaseId when given)? */
export function intentMatches(data: Record<string, any> | undefined, kind: IntentKind, gen: number, leaseId?: string | null): boolean {
  const i = intentOf(data);
  if (!i || i.kind !== kind || i.gen !== gen) return false;
  if (leaseId !== undefined && leaseId !== null && i.leaseId !== leaseId) return false;
  return true;
}

export type ScheduleOutcome = "scheduled" | "skipped" | "failed" | "stale";

/** Count one enqueue failure for today (Pacific); crossing the threshold raises an alert (once per day). */
export async function countEnqueueFailure(nowMs = Date.now()): Promise<number> {
  const date = pacificDate(new Date(nowMs));
  const ref = db.doc(`counters/task-enqueue-fail-${date}`);
  let count = 0;
  try {
    count = await db.runTransaction(async (tx) => {
      const n = Number((await tx.get(ref)).get("count") ?? 0) + 1;
      tx.set(ref, { date, count: n, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return n;
    });
  } catch (e) {
    logger.error("could not count enqueue failure", { error: e instanceof Error ? e.message : String(e) });
    return 0;
  }
  if (count > ENQUEUE_FAILURE_ALERT_THRESHOLD) {
    await raiseAlert("task_enqueue_failures", `오늘 예약 걸기 실패가 ${count}건입니다.`, date, { count, date });
  }
  return count;
}

/**
 * Enqueue the task for an intent that was just committed on `ref`. Payload: { path, kind, gen, leaseId, ...extra }.
 * - success: records intent.scheduledAt (only if the doc still has this gen)
 * - ALREADY_EXISTS: the id was used before. If the doc still carries this intent, bump gen (new id) and retry.
 * - other failure: counted for the daily alert; the intent stays for nightlySweep.
 * Never throws.
 */
export async function scheduleIntent(
  ref: DocumentReference,
  queue: QueueName,
  intent: Pick<Intent, "kind" | "gen" | "runAt" | "leaseId">,
  extra: Record<string, unknown> = {},
): Promise<ScheduleOutcome> {
  const enq = currentEnqueuer();
  if (!enq) return "skipped"; // emulator without Cloud Tasks: immediate paths + nightlySweep cover it
  let cur = { ...intent };
  for (let attempt = 0; attempt < 3; attempt++) {
    const id = taskIdFor(ref.id, cur.kind, cur.gen);
    try {
      await enq.enqueue(queue, { path: ref.path, kind: cur.kind, gen: cur.gen, leaseId: cur.leaseId ?? null, ...extra }, { id, scheduleTime: cur.runAt.toDate() });
    } catch (e) {
      if (!isAlreadyExists(e)) {
        logger.warn("task enqueue failed", { queue, path: ref.path, kind: cur.kind, gen: cur.gen, error: e instanceof Error ? e.message : String(e) });
        await countEnqueueFailure();
        return "failed";
      }
      // 7.5.1 B: the name was used. Re-check the doc; still due with this gen → new gen, new name.
      const bumped = await db
        .runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          const data = snap.data();
          if (!intentMatches(data, cur.kind, cur.gen)) return null;
          const prev = intentOf(data)!;
          const next = newIntent(data!.intentGen ?? prev.gen, prev.kind, prev.runAt.toMillis(), prev.leaseId);
          tx.update(ref, { intentGen: next.intentGen, intent: next.intent });
          return next.intent;
        })
        .catch(() => null);
      if (!bumped) return "stale";
      cur = bumped;
      continue;
    }
    await db
      .runTransaction(async (tx) => {
        const data = (await tx.get(ref)).data();
        if (intentMatches(data, cur.kind, cur.gen)) tx.update(ref, { "intent.scheduledAt": Timestamp.now() });
      })
      .catch(() => undefined);
    return "scheduled";
  }
  await countEnqueueFailure();
  return "failed";
}

/** Enqueue a plain task (no intent doc), e.g. the cleanup continuation. ALREADY_EXISTS counts as done. */
export async function enqueuePlain(queue: QueueName, payload: Record<string, unknown>, opts: EnqueueOpts): Promise<ScheduleOutcome> {
  const enq = currentEnqueuer();
  if (!enq) return "skipped";
  try {
    await enq.enqueue(queue, payload, opts);
    return "scheduled";
  } catch (e) {
    if (isAlreadyExists(e)) return "scheduled";
    logger.warn("task enqueue failed", { queue, id: opts.id, error: e instanceof Error ? e.message : String(e) });
    await countEnqueueFailure();
    return "failed";
  }
}

/** Is an error worth an automatic retry (Firestore/gRPC transient codes, network errors)? */
export function isTransientError(e: unknown): boolean {
  const err = (e ?? {}) as { code?: unknown; message?: unknown };
  const code = err.code;
  if (typeof code === "number") return [1, 2, 4, 8, 10, 13, 14].includes(code);
  if (typeof code === "string") {
    if (/^(cancelled|unknown|deadline-exceeded|resource-exhausted|aborted|internal|unavailable)$/i.test(code)) return true;
    if (/^(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|EPIPE|ENOTFOUND)$/.test(code)) return true;
  }
  return /UNAVAILABLE|DEADLINE_EXCEEDED|ABORTED|RESOURCE_EXHAUSTED|ECONNRESET|ETIMEDOUT|socket hang up/i.test(String(err.message ?? ""));
}
