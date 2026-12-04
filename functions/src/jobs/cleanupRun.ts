// cleanupJobs with steps, deadline and continuation (design.md 7.5 예약 작업 정리, 7.5.1 E).
//
// One record per Pacific date: jobRuns/cleanup-{date} (lease, continuations, status) and one progress doc per step:
// jobRuns/cleanup-{date}/steps/{step} = { status, cursor, counts, attempts, error, finishedAt }.
// - Common deadline: start + 480 s. A step that is still going saves its resume point and stops.
// - Each step works in batches (cap ~500 per batch) and saves its cursor after every batch.
// - A failing step is recorded and the next step still runs; only unfinished / failed steps run again.
// - What is left goes to a continuation task 10 minutes later (cleanupContinue queue, id cleanup-{date}-{n}),
//   at most 6 per day; after that an alert.
// - Overlapping runs of the same date: only the holder of the date doc's lease (10 min) works.
// - DST: the date key decides (03:00 twice or skipped → still one run per date). The day is marked done only when
//   every step is done.
// Effective expiries (admin-set password 7 days, delegation end) do not depend on this job (9.14.10 A/F).
import { logger } from "firebase-functions/v2";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { randomId } from "../lib/links";
import { raiseAlert } from "../lib/opsAlert";
import { enqueuePlain, QUEUE } from "../lib/tasks";
import { addDays, pacificDate } from "../shared/time";
import { cleanupAnonymousUsersPage, runCleanupAuthAccounts } from "../accounts/cleanup";
import { runExpireAdminSetPasswords } from "../accounts/adminPasswords";
import { cleanupSignatureDeletions } from "../signatures/lifecycle";
import {
  cleanupCancelledDuplicates,
  cleanupDraftOrphansMonthly,
  cleanupExpiredDraftsBatch,
  cleanupExpiredRecords,
  cleanupOldMail,
  purgeProcessedOcrStatEvents,
  retentionCandidates,
} from "./cleanup";
import { PartialFailure, type JobCtx } from "./runner";

export const CLEANUP_BUDGET_MS = 480_000;
export const CLEANUP_LEASE_MS = 10 * 60_000;
export const CLEANUP_CONTINUE_DELAY_S = 600;
export const CLEANUP_MAX_CONTINUATIONS = 6;
export const CLEANUP_BATCH_CAP = 500;

export interface StepBudget {
  ctx: JobCtx;
  cursor: string | null;
  cap: number;
  deadlineMs: number;
}

export interface StepResult {
  done: boolean;
  cursor?: string | null;
  counts?: Record<string, unknown>;
  /** Items that failed in this batch (the step is retried from the start by a later run). */
  failed?: number;
}

export interface CleanupStep {
  name: string;
  run(b: StepBudget): Promise<StepResult>;
}

/** Wrap a task that works through its own bounded loop in one call. */
const whole = (name: string, fn: (ctx: JobCtx) => Promise<unknown>): CleanupStep => ({
  name,
  async run(b) {
    try {
      const r = await fn(b.ctx);
      return { done: true, counts: (r && typeof r === "object" ? (r as Record<string, unknown>) : { result: r ?? null }) };
    } catch (e) {
      if (e instanceof PartialFailure) {
        const c = (e.counts && typeof e.counts === "object" ? (e.counts as Record<string, unknown>) : {});
        return { done: true, counts: c, failed: Number((c as { failed?: number }).failed ?? 1) || 1 };
      }
      throw e;
    }
  },
});

export const CLEANUP_STEPS: CleanupStep[] = [
  {
    name: "expiredDrafts",
    async run(b) {
      const r = await cleanupExpiredDraftsBatch(b.ctx, { cap: b.cap, cursor: b.cursor, deadlineMs: b.deadlineMs });
      return { done: r.done, cursor: r.cursor, counts: { ...r.out }, failed: r.out.failed };
    },
  },
  whole("draftOrphans", cleanupDraftOrphansMonthly),
  whole("expiredRecords", cleanupExpiredRecords),
  whole("oldMail", cleanupOldMail),
  { name: "signatureDeletions", run: (b) => cleanupSignatureDeletions(b.ctx.nowMs, b.cap) },
  {
    name: "problemReports",
    async run(b) {
      const rows = await db.collection("problemReports").where("expiresAt", "<=", Timestamp.fromMillis(b.ctx.nowMs))
        .orderBy("expiresAt").limit(b.cap).get();
      const batch = db.batch();
      rows.docs.forEach((doc) => batch.delete(doc.ref));
      if (!rows.empty) await batch.commit();
      return { done: rows.size < b.cap, counts: { deleted: rows.size } };
    },
  },
  whole("cancelledDuplicates", cleanupCancelledDuplicates),
  whole("retentionCandidates", retentionCandidates),
  whole("ocrStatEvents", purgeProcessedOcrStatEvents),
  // Folded in from the former separate schedules (7.5): cleanupAuthAccounts, cleanupAnonymousUsers, expireAdminSetPasswords.
  {
    name: "authAccounts",
    async run(b) {
      const r = await runCleanupAuthAccounts({ nowMs: b.ctx.nowMs });
      return { done: true, counts: { ...r, emailMismatches: r.emailMismatches.length, investigate: r.investigate.length }, failed: r.failures };
    },
  },
  {
    name: "anonymousUsers",
    async run(b) {
      const r = await cleanupAnonymousUsersPage({ nowMs: b.ctx.nowMs, pageToken: b.cursor, pageSize: b.cap });
      return { done: !r.nextPageToken, cursor: r.nextPageToken, counts: { deleted: r.deleted, kept: r.kept } };
    },
  },
  {
    name: "adminSetPasswords",
    async run(b) {
      const r = await runExpireAdminSetPasswords(b.ctx.nowMs);
      return { done: true, counts: { retired: r.retired.length } };
    },
  },
];

export const cleanupDateRef = (date: string) => db.doc(`jobRuns/cleanup-${date}`);
const stepRef = (date: string, step: string) => db.doc(`jobRuns/cleanup-${date}/steps/${step}`);

export type CleanupRunStatus = "done" | "continued" | "incomplete" | "busy" | "already_done";

export interface CleanupRunOpts {
  nowMs?: number;
  /** Pacific date the run belongs to (a continuation passes its date). Default: date of nowMs. */
  date?: string;
  /** Override for tests: deadline instant. Default: start + 480 s. */
  deadlineMs?: number;
  steps?: CleanupStep[];
  cap?: number;
}

function addCounts(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(a ?? {}) };
  for (const [k, v] of Object.entries(b ?? {})) {
    out[k] = typeof v === "number" && typeof out[k] === "number" ? (out[k] as number) + v : v;
  }
  return JSON.parse(JSON.stringify(out));
}

/** Take the date doc's lease. Null = someone else holds it, or the day is already done. */
async function acquire(date: string, nowMs: number): Promise<{ leaseId: string; first: boolean; continuations: number } | CleanupRunStatus> {
  const ref = cleanupDateRef(date);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const cur = snap.data();
    if (cur?.status === "done") return "already_done" as const;
    const lease = cur?.lease as { id: string; expiresAt: Timestamp } | null | undefined;
    if (lease && lease.expiresAt.toMillis() > nowMs) return "busy" as const;
    const leaseId = randomId(12);
    tx.set(
      ref,
      {
        job: "cleanupJobs",
        today: date,
        status: "running",
        lease: { id: leaseId, expiresAt: Timestamp.fromMillis(nowMs + CLEANUP_LEASE_MS) },
        runs: FieldValue.increment(1),
        lastRunAt: Timestamp.fromMillis(nowMs),
        ...(snap.exists ? {} : { startedAt: Timestamp.fromMillis(nowMs), continuations: 0 }),
      },
      { merge: true },
    );
    return { leaseId, first: !snap.exists, continuations: Number(cur?.continuations ?? 0) };
  });
}

/** Release the lease (only if still ours) and write the outcome. */
async function release(date: string, leaseId: string, upd: Record<string, unknown>): Promise<boolean> {
  const ref = cleanupDateRef(date);
  return db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data();
    if (cur?.lease?.id !== leaseId) return false;
    tx.update(ref, { ...upd, lease: null });
    return true;
  });
}

export async function runCleanup(opts: CleanupRunOpts = {}): Promise<{ status: CleanupRunStatus; date: string; steps: Record<string, string> }> {
  const startMs = Date.now();
  const nowMs = opts.nowMs ?? startMs;
  const date = opts.date ?? pacificDate(new Date(nowMs));
  const steps = opts.steps ?? CLEANUP_STEPS;
  const cap = opts.cap ?? CLEANUP_BATCH_CAP;
  const deadlineMs = opts.deadlineMs ?? startMs + CLEANUP_BUDGET_MS;
  const got = await acquire(date, nowMs);
  if (typeof got === "string") return { status: got, date, steps: {} };

  if (got.first) await checkPreviousDay(date);

  const ctx: JobCtx = { nowMs, today: date };
  const states: Record<string, string> = {};
  for (const step of steps) {
    const ref = stepRef(date, step.name);
    const st = (await ref.get()).data() ?? {};
    if (st.status === "done") {
      states[step.name] = "done";
      continue;
    }
    // A failed step starts over (its failed items get another try); a running one resumes at its cursor.
    let cursor: string | null = st.status === "failed" ? null : ((st.cursor as string | null | undefined) ?? null);
    let failedItems = st.status === "failed" ? 0 : Number(st.failedItems ?? 0);
    let counts = (st.counts as Record<string, unknown> | undefined) ?? {};
    states[step.name] = String(st.status ?? "pending");
    for (;;) {
      if (Date.now() >= deadlineMs) break;
      let res: StepResult;
      try {
        res = await step.run({ ctx, cursor, cap, deadlineMs });
      } catch (e) {
        const error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        logger.error(`cleanupJobs: step ${step.name} failed`, { date, error });
        await ref.set({ status: "failed", cursor: null, error, attempts: FieldValue.increment(1), updatedAt: Timestamp.now() }, { merge: true });
        states[step.name] = "failed";
        break;
      }
      cursor = res.cursor ?? null;
      counts = addCounts(counts, res.counts);
      failedItems += res.failed ?? 0;
      const status = res.done ? (failedItems > 0 ? "failed" : "done") : "running";
      await ref.set(
        {
          status,
          cursor: res.done ? null : cursor,
          counts,
          failedItems,
          error: status === "failed" ? `${failedItems} item(s) failed` : null,
          attempts: FieldValue.increment(1),
          updatedAt: Timestamp.now(),
          ...(res.done ? { finishedAt: Timestamp.now() } : {}),
        },
        { merge: true },
      );
      states[step.name] = status;
      if (res.done) break;
    }
    if (Date.now() >= deadlineMs) break;
  }

  const allDone = steps.every((s) => states[s.name] === "done");
  if (allDone) {
    await release(date, got.leaseId, { status: "done", completedAt: Timestamp.now() });
    logger.info("cleanupJobs done", { date, steps: states });
    return { status: "done", date, steps: states };
  }
  if (got.continuations >= CLEANUP_MAX_CONTINUATIONS) {
    await release(date, got.leaseId, { status: "incomplete" });
    await raiseAlert("cleanup_incomplete", `${date} 정리 작업이 이어서 하기 ${CLEANUP_MAX_CONTINUATIONS}번 뒤에도 끝나지 않았습니다.`, date, { date, steps: states });
    return { status: "incomplete", date, steps: states };
  }
  const n = got.continuations + 1;
  await release(date, got.leaseId, { status: "partial", continuations: n });
  await enqueuePlain(QUEUE.cleanup, { date, n }, { id: `cleanup-${date}-${n}`, scheduleTime: new Date(Date.now() + CLEANUP_CONTINUE_DELAY_S * 1000) });
  logger.info("cleanupJobs continues later", { date, n, steps: states });
  return { status: "continued", date, steps: states };
}

/** The first run of a date checks that the previous date's cleanup completed (7.4 놓치지 않기). */
async function checkPreviousDay(date: string): Promise<void> {
  const prev = addDays(date, -1);
  const d = (await cleanupDateRef(prev).get()).data();
  if (d && d.status !== "done") {
    await raiseAlert("cleanup_previous_incomplete", `${prev} 정리 작업이 끝나지 않았습니다(상태: ${String(d.status)}).`, prev, { date: prev, status: d.status ?? null });
  }
}
