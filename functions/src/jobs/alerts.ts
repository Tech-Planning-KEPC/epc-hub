// Alert checks (design.md 7.5.1 C). Delivered by lib/opsAlert.raiseAlert (structured ERROR log line with the fixed
// `alert` label for a Cloud Monitoring log-based alert, plus the ops alert mail), at most once per day and kind.
import { db, Timestamp } from "../lib/firebase";
import { raiseAlert } from "../lib/opsAlert";
import { ENQUEUE_FAILURE_ALERT_THRESHOLD } from "../lib/tasks";
import { addDays } from "../shared/time";
import type { JobCtx } from "./runner";

/** dailyJobs 08:00: last night's nightlySweep (00:05 the same Pacific date) must have finished. */
export async function nightlySweepCheck(ctx: JobCtx) {
  const runs = await db.collection("jobRuns").where("job", "==", "nightlySweep").where("today", "==", ctx.today).get();
  const statuses = runs.docs.map((d) => String(d.get("status")));
  if (statuses.includes("done")) return { ok: true, runs: statuses.length };
  const what = statuses.length ? `실패하거나 끝나지 않았습니다(${statuses.join(", ")})` : "실행되지 않았습니다";
  const alerted = await raiseAlert("nightly_sweep_missing", `${ctx.today} 밤 12시 점검(nightlySweep)이 ${what}.`, ctx.today, { date: ctx.today, statuses });
  return { ok: false, runs: statuses.length, alerted };
}

/** More than 10 enqueue failures on a Pacific day (yesterday's full day and today so far). */
export async function taskEnqueueFailuresCheck(ctx: JobCtx) {
  const out: Record<string, number> = {};
  for (const date of [addDays(ctx.today, -1), ctx.today]) {
    const n = Number((await db.doc(`counters/task-enqueue-fail-${date}`).get()).get("count") ?? 0);
    out[date] = n;
    if (n > ENQUEUE_FAILURE_ALERT_THRESHOLD) {
      await raiseAlert("task_enqueue_failures", `${date} 예약 걸기 실패가 ${n}건입니다.`, date, { date, count: n });
    }
  }
  return out;
}

export const MAIL_WAIT_ALERT_MS = 6 * 3600_000;
const WATCHED_TYPES = new Set(["approval_request", "deposit_reminder"]);

/**
 * The oldest approval request / deposit reminder still waiting (queued, retry, unknown) for over 6 hours, counted
 * from max(createdAt, notBefore). Uses the (status, createdAt) index.
 */
export async function mailWaitingCheck(ctx: JobCtx) {
  const reportDeadline = Timestamp.fromMillis(ctx.nowMs - 3600_000);
  const [unexpandedReports, unsentReports] = await Promise.all([
    db.collection("mailEvents").where("type", "==", "problem_report").where("status", "==", "pending")
      .where("createdAt", "<", reportDeadline).limit(1).get(),
    db.collection("mailJobs").where("type", "==", "problem_report").where("status", "in", ["queued", "retry", "unknown", "sending"])
      .where("createdAt", "<", reportDeadline).limit(1).get(),
  ]);
  if (!unexpandedReports.empty || !unsentReports.empty) {
    await raiseAlert("problem_report_delivery", "한 시간 넘게 발송되지 않은 문제 신고가 있습니다.", ctx.today + ":waiting");
  }
  const q = await db
    .collection("mailJobs")
    .where("status", "in", ["queued", "retry", "unknown"])
    .where("createdAt", "<=", Timestamp.fromMillis(ctx.nowMs - MAIL_WAIT_ALERT_MS))
    .orderBy("createdAt")
    .limit(300)
    .get();
  let count = 0;
  let oldestMs: number | null = null;
  for (const d of q.docs) {
    if (!WATCHED_TYPES.has(String(d.get("type")))) continue;
    const created = (d.get("createdAt") as Timestamp | undefined)?.toMillis() ?? ctx.nowMs;
    const notBefore = (d.get("notBefore") as Timestamp | null | undefined)?.toMillis?.() ?? 0;
    const since = Math.max(created, notBefore);
    if (ctx.nowMs - since <= MAIL_WAIT_ALERT_MS) continue;
    count++;
    oldestMs = oldestMs === null ? since : Math.min(oldestMs, since);
  }
  if (!count) return { waiting: 0 };
  const hours = Math.floor((ctx.nowMs - oldestMs!) / 3600_000);
  const alerted = await raiseAlert("mail_waiting", `승인 요청·입금 안내 메일 ${count}건이 6시간 넘게 기다리고 있습니다(가장 오래된 것 ${hours}시간).`, ctx.today, { count, hours });
  return { waiting: count, hours, alerted };
}
