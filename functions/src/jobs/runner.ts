// Job runner for the scheduled jobs (design.md 7.4 놓치지 않기 위한 규칙).
// - Every run writes jobRuns/{job}-{startIso} (running -> done | failed) with per-task counts and errors.
// - Tasks are isolated: one failing task is recorded and the others still run.
// - A failed run, or an earlier run of the same job left in `running` (timed out / crashed), enqueues job_failed.
import { logger } from "firebase-functions/v2";
import { db, Timestamp } from "../lib/firebase";
import { pacificDate } from "../shared/time";
import { enqueueOnce } from "./mail";

export type JobName = "dailyJobs" | "weeklyJobs" | "cleanupJobs" | "nightlySweep";

export interface JobCtx {
  /** Logical "now" for the run (tests pass a fixed value). */
  nowMs: number;
  /** Pacific calendar date of nowMs (YYYY-MM-DD). */
  today: string;
}

export interface Task {
  name: string;
  run: (ctx: JobCtx) => Promise<unknown>;
}

export interface JobRunResult {
  runId: string;
  status: "done" | "failed";
  counts: Record<string, unknown>;
  errors: Record<string, string>;
}

/** A run still `running` this long after it started is treated as not finished (function timeout is 9 min). */
export const ABANDONED_AFTER_MS = 30 * 60_000;

export const jobRunRef = (runId: string) => db.doc(`jobRuns/${runId}`);

/** Thrown by a task that finished its loop but had per-item failures: keeps its counts in the run record. */
export class PartialFailure extends Error {
  constructor(
    message: string,
    readonly counts: unknown,
  ) {
    super(message);
  }
}

/** Run per-item work; count failures instead of stopping, then report them as one PartialFailure. */
export async function eachIsolated<T>(items: T[], fn: (item: T) => Promise<void>, onError?: (item: T, e: unknown) => void): Promise<number> {
  let failed = 0;
  for (const it of items) {
    try {
      await fn(it);
    } catch (e) {
      failed++;
      onError?.(it, e);
    }
  }
  return failed;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

async function createRunDoc(job: JobName, ctx: JobCtx): Promise<string> {
  const startIso = new Date().toISOString();
  const base = `${job}-${startIso}`;
  for (let i = 0; i < 5; i++) {
    const runId = i === 0 ? base : `${base}-${i}`;
    try {
      await jobRunRef(runId).create({
        job,
        status: "running",
        startedAt: Timestamp.now(),
        logicalNow: Timestamp.fromMillis(ctx.nowMs),
        today: ctx.today,
        counts: {},
        errors: {},
        error: null,
        finishedAt: null,
      });
      return runId;
    } catch (e: any) {
      if (e?.code === 6 || /already exists/i.test(String(e?.message))) continue;
      throw e;
    }
  }
  throw new Error("could not create jobRuns doc");
}

/** Earlier runs of this job that never finished: mark them abandoned and alert once per run. */
async function reportAbandonedRuns(job: JobName, currentRunId: string): Promise<number> {
  const snap = await db.collection("jobRuns").where("job", "==", job).where("status", "==", "running").get();
  let n = 0;
  for (const d of snap.docs) {
    if (d.id === currentRunId) continue;
    const started = (d.get("startedAt") as Timestamp | undefined)?.toMillis() ?? 0;
    if (Date.now() - started < ABANDONED_AFTER_MS) continue;
    await d.ref.update({ status: "abandoned", finishedAt: Timestamp.now(), error: "run did not finish" });
    await enqueueOnce({
      type: "job_failed",
      to: [{ kind: "admins" }, { kind: "ops" }],
      data: { job, error: `실행 ${d.id}이(가) 끝나지 않았습니다.` },
      dedupeKey: `job_failed:${d.id}`,
    });
    n++;
  }
  return n;
}

export async function runJob(job: JobName, tasks: Task[], opts: { nowMs?: number } = {}): Promise<JobRunResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const ctx: JobCtx = { nowMs, today: pacificDate(new Date(nowMs)) };
  const runId = await createRunDoc(job, ctx);
  const counts: Record<string, unknown> = {};
  const errors: Record<string, string> = {};

  try {
    const abandoned = await reportAbandonedRuns(job, runId);
    if (abandoned) counts.abandonedRuns = abandoned;
  } catch (e) {
    errors.abandonedRuns = errText(e);
  }

  for (const t of tasks) {
    try {
      const r = await t.run(ctx);
      counts[t.name] = r === undefined ? null : r;
    } catch (e) {
      errors[t.name] = errText(e);
      if (e instanceof PartialFailure) counts[t.name] = e.counts;
      logger.error(`${job}: task ${t.name} failed`, { runId, error: errors[t.name] });
    }
  }

  const failed = Object.keys(errors).length > 0;
  const error = failed
    ? Object.entries(errors)
        .map(([k, v]) => `${k}: ${v}`)
        .join("; ")
        .slice(0, 1000)
    : null;
  try {
    await jobRunRef(runId).update({
      status: failed ? "failed" : "done",
      counts: JSON.parse(JSON.stringify(counts)),
      errors,
      error,
      finishedAt: Timestamp.now(),
    });
  } catch (e) {
    logger.error(`${job}: could not finish jobRuns doc`, { runId, error: errText(e) });
  }
  if (failed) {
    try {
      await enqueueOnce({
        type: "job_failed",
        to: [{ kind: "admins" }, { kind: "ops" }],
        data: { job, error: error!.slice(0, 300) },
        dedupeKey: `job_failed:${runId}`,
      });
    } catch (e) {
      logger.error(`${job}: could not enqueue job_failed`, { runId, error: errText(e) });
    }
  }
  logger.info(`${job} finished`, { runId, status: failed ? "failed" : "done", counts });
  return { runId, status: failed ? "failed" : "done", counts, errors };
}
