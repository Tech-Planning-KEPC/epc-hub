// weeklyJobs (design.md 6.4, 7.1 미입금 30일 넘은 수표 | 재정부 | 매주 | 운영 알림 주소).
import { listUnpaidOver30 } from "../payments/jobs";
import { addDays } from "../shared/time";
import { enqueueOnce } from "./mail";
import type { JobCtx, Task } from "./runner";

/** Monday (YYYY-MM-DD) of the week containing a Pacific date. */
export function weekStart(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
  return addDays(date, -((dow + 6) % 7));
}

/** One list a week (keyed by the Monday of the run's Pacific week) to role finance; the mail module falls back to ops. */
export async function unpaidChecksWeekly(ctx: JobCtx) {
  const items = await listUnpaidOver30(ctx.today);
  if (!items.length) return { count: 0, sent: false };
  const sent = await enqueueOnce({
    type: "unpaid_checks_weekly",
    to: [{ kind: "role", role: "finance" }],
    data: { items: items.map((i) => ({ checkNumber: i.checkNumber, claimNos: i.claimNos, sentOn: i.sentOn })) },
    dedupeKey: `unpaid_checks_weekly:${weekStart(ctx.today)}`,
  });
  return { count: items.length, sent };
}

export const WEEKLY_TASKS: Task[] = [{ name: "unpaidChecks", run: unpaidChecksWeekly }];
