// jobs module: scheduled jobs (design.md 7.4). Each run writes jobRuns/{job}-{startIso} and alerts on failure.
import { onSchedule } from "firebase-functions/v2/scheduler";
import { REGION, TIME_ZONE } from "../shared/constants";
import { CLEANUP_TASKS } from "./cleanup";
import { DAILY_TASKS } from "./daily";
import { runJob } from "./runner";
import { WEEKLY_TASKS } from "./weekly";

const base = { region: REGION, timeZone: TIME_ZONE, timeoutSeconds: 540, retryCount: 0 } as const;

/** 매일 08:00 PT: reminders, timelines, alarms (7.4). Stuck scan jobs run sharp, hence the memory. */
export const dailyJobs = onSchedule({ ...base, schedule: "0 8 * * *", memory: "1GiB" }, async () => {
  await runJob("dailyJobs", DAILY_TASKS);
});

/** 매주 월요일 08:00 PT: unpaid checks over 30 days to finance. */
export const weeklyJobs = onSchedule({ ...base, schedule: "0 8 * * 1" }, async () => {
  await runJob("weeklyJobs", WEEKLY_TASKS);
});

/** 매일 03:00 PT: drafts, stray copies, expired records, old mail, cancelled-claim reservations, retention report. */
export const cleanupJobs = onSchedule({ ...base, schedule: "0 3 * * *", memory: "512MiB" }, async () => {
  await runJob("cleanupJobs", CLEANUP_TASKS);
});
