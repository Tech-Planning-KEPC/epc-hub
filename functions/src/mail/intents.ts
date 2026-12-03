// Mail intents (design.md 7.5, 7.5.1 A-C): the executors behind the mailRetry task queue and nightlySweep.
//  - mail_send: retry at the backoff time, admin [다시 보내기], resend after an unknown result, notBefore mails
//  - lease_check: lease expiry + 1 min; a job still `sending` under the same lease → unknown + one resend
// recoverExpiredLease is the ONE transactional recovery used by the lease_check task, nightlySweep and the legacy
// mailWorker, so whichever runs first is the only one that writes `unknown` and the resend intent.
import { logger } from "firebase-functions/v2";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { intentMatches, intentOf, newIntent, QUEUE, scheduleIntent, type Intent, type IntentKind } from "../lib/tasks";
import { planCodeScrub } from "./scrub";
import { jobRef, processJob, type ProcessOutcome } from "./send";

export type RecoverOutcome = "unknown" | "failed" | "not_expired" | "not_sending" | "stale";

/**
 * A job still `sending` after its lease expired: the function died, maybe after SMTP accepted it.
 * First time → `unknown` + mail_send intent (send once more, accepting a possible duplicate); after the one unknown
 * retry (`unknownRetried`) → `failed`. With `leaseId` / `intentGen` (lease_check task) the job must still carry that
 * lease and intent. Returns the resend intent when one was written (caller enqueues / runs it after commit).
 */
export async function recoverExpiredLease(
  jobId: string,
  opts: { nowMs?: number; leaseId?: string | null; intentGen?: number } = {},
): Promise<{ outcome: RecoverOutcome; intent: Intent | null }> {
  const nowMs = opts.nowMs ?? Date.now();
  const ref = jobRef(jobId);
  return db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data() as Record<string, any> | undefined;
    if (!cur || cur.status !== "sending") return { outcome: "not_sending" as const, intent: null };
    if (opts.leaseId && cur.leaseId !== opts.leaseId) return { outcome: "stale" as const, intent: null };
    if (opts.intentGen !== undefined && !intentMatches(cur, "lease_check", opts.intentGen, opts.leaseId ?? undefined)) {
      return { outcome: "stale" as const, intent: null };
    }
    if (((cur.leaseExpiresAt as Timestamp | null)?.toMillis() ?? 0) > nowMs) return { outcome: "not_expired" as const, intent: null };
    const base = { leaseId: null, leaseExpiresAt: null, updatedAt: FieldValue.serverTimestamp() };
    if (cur.unknownRetried) {
      const scrub = await planCodeScrub(tx, String(cur.type), String(cur.eventId), jobId);
      tx.update(ref, { ...base, intent: null, status: "failed", nextAttemptAt: null, lastError: "unknown_after_retry" });
      scrub?.();
      return { outcome: "failed" as const, intent: null };
    }
    const ni = newIntent(cur.intentGen, "mail_send", nowMs);
    tx.update(ref, { ...base, ...ni, status: "unknown", unknownRetried: true, nextAttemptAt: Timestamp.fromMillis(nowMs), lastError: "lease_expired" });
    return { outcome: "unknown" as const, intent: ni.intent };
  });
}

export interface MailTaskPayload {
  /** mailJobs/{id} (task payloads carry the doc path). */
  path?: string;
  jobId?: string;
  kind: IntentKind;
  gen: number;
  leaseId?: string | null;
}

export type MailIntentOutcome = "stale" | "early" | RecoverOutcome | ProcessOutcome;

const jobIdOf = (p: MailTaskPayload) => p.jobId ?? String(p.path ?? "").replace(/^mailJobs\//, "");

/**
 * Run one mail intent (task or sweep). Does nothing unless the job still carries this kind + gen (+ leaseId).
 * Before runAt: leaves the intent and returns "early" (the task or nightlySweep runs it later).
 */
export async function runMailIntent(p: MailTaskPayload, nowMs = Date.now()): Promise<MailIntentOutcome> {
  const jobId = jobIdOf(p);
  if (!jobId || jobId.includes("/")) return "stale";
  const snap = await jobRef(jobId).get();
  const data = snap.data();
  if (!intentMatches(data, p.kind, p.gen, p.leaseId ?? undefined)) return "stale";
  const intent = intentOf(data)!;
  if (intent.runAt.toMillis() > nowMs) return "early";
  if (p.kind === "mail_send") return processJob(jobId, { intentGen: p.gen });
  if (p.kind === "lease_check") {
    const r = await recoverExpiredLease(jobId, { nowMs, leaseId: intent.leaseId, intentGen: p.gen });
    if (r.intent) return resendNow(jobId, r.intent);
    return r.outcome;
  }
  return "stale";
}

/** After an unknown recovery: enqueue the resend intent (safety net) and try it right away. */
export async function resendNow(jobId: string, intent: Intent): Promise<MailIntentOutcome> {
  await scheduleIntent(jobRef(jobId), QUEUE.mail, intent);
  try {
    await processJob(jobId, { intentGen: intent.gen });
  } catch (e) {
    logger.warn("resend after unknown failed; the intent stays for the task / nightly sweep", { jobId, error: e instanceof Error ? e.message : String(e) });
  }
  return "unknown";
}

/** nightlySweep: every mail job whose intent runAt has passed (task never enqueued, lost, or failed). */
export async function runDueMailIntents(nowMs = Date.now(), limit = 500): Promise<Record<string, number>> {
  const q = await db.collection("mailJobs").where("intent.runAt", "<=", Timestamp.fromMillis(nowMs)).orderBy("intent.runAt").limit(limit).get();
  const counts: Record<string, number> = { found: q.size };
  for (const d of q.docs) {
    const i = intentOf(d.data());
    if (!i) continue;
    try {
      const out = await runMailIntent({ jobId: d.id, kind: i.kind, gen: i.gen, leaseId: i.leaseId }, nowMs);
      counts[out] = (counts[out] ?? 0) + 1;
    } catch (e) {
      counts.error = (counts.error ?? 0) + 1;
      logger.warn("mail intent failed", { jobId: d.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return counts;
}
