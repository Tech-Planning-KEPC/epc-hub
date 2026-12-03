// jobs module: scheduled jobs (design.md 7.4, 7.5). Each run writes jobRuns records and alerts on failure.
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { logger } from "firebase-functions/v2";
import { REGION, TIME_ZONE } from "../shared/constants";
import { LINK_SIGNING_KEY } from "../lib/links";
import { MAIL_SEND_SA, RUNTIME_SA } from "../lib/serviceAccounts";
import { runCleanup } from "./cleanupRun";
import { DAILY_TASKS } from "./daily";
import { NIGHTLY_TASKS } from "./nightly";
import { runJob } from "./runner";
import { WEEKLY_TASKS } from "./weekly";

const base = { region: REGION, timeZone: TIME_ZONE, timeoutSeconds: 540, retryCount: 0 } as const;

/**
 * 매일 00:05 PT (7.5): the nightly sweep. It sends mail (due jobs, recovered leases), so it runs as the mail-sending
 * service account (GMAIL_APP_PASSWORD read access), like the legacy mailWorker.
 */
export const nightlySweep = onSchedule(
  { ...base, schedule: "5 0 * * *", secrets: [LINK_SIGNING_KEY], ...(MAIL_SEND_SA ? { serviceAccount: MAIL_SEND_SA } : {}) },
  async () => {
    await runJob("nightlySweep", NIGHTLY_TASKS);
  },
);

/** 매일 08:00 PT: reminders, timelines, alarms (7.4). Stuck scan jobs run sharp, hence the memory. */
export const dailyJobs = onSchedule({ ...base, schedule: "0 8 * * *", memory: "1GiB" }, async () => {
  await runJob("dailyJobs", DAILY_TASKS);
});

/** 매주 월요일 08:00 PT: unpaid checks over 30 days to finance. */
export const weeklyJobs = onSchedule({ ...base, schedule: "0 8 * * 1" }, async () => {
  await runJob("weeklyJobs", WEEKLY_TASKS);
});

/**
 * 매일 03:00 PT: drafts, stray copies, expired records, old mail, cancelled-claim reservations, retention report, and
 * (1.20) login account cleanup, anonymous users, admin-set password expiry — as steps with progress records,
 * a 480 s deadline and continuation tasks (jobs/cleanupRun.ts, 7.5.1 E).
 */
export const cleanupJobs = onSchedule({ ...base, schedule: "0 3 * * *", memory: "512MiB", secrets: [LINK_SIGNING_KEY] }, async () => {
  const r = await runCleanup();
  logger.info("cleanupJobs", r);
});

/** cleanupContinue queue: the same date's remaining steps, 10 minutes later (id cleanup-{date}-{n}). */
export const cleanupContinue = onTaskDispatched<{ date: string; n: number }>(
  {
    region: REGION,
    timeoutSeconds: 540,
    memory: "512MiB",
    secrets: [LINK_SIGNING_KEY],
    retryConfig: { maxAttempts: 2, minBackoffSeconds: 120 },
    rateLimits: { maxConcurrentDispatches: 1 },
    ...(RUNTIME_SA ? { invoker: [RUNTIME_SA] } : {}),
  },
  async (req) => {
    const date = String(req.data?.date ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    const r = await runCleanup({ date });
    logger.info("cleanupContinue", { n: req.data?.n, ...r });
  },
);
