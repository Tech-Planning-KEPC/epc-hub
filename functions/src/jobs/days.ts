// Pacific calendar-day arithmetic for job deadlines (design.md 6.4 날짜 기준, 7.4).
import { pacificDate } from "../shared/time";

const DAY_MS = 86_400_000;

/** Whole Pacific calendar days from date a to date b (YYYY-MM-DD), DST-independent. */
export function daysBetween(a: string, b: string): number {
  const [ya, ma, da] = a.split("-").map(Number);
  const [yb, mb, db] = b.split("-").map(Number);
  return Math.round((Date.UTC(yb, mb - 1, db) - Date.UTC(ya, ma - 1, da)) / DAY_MS);
}

/** Pacific calendar days elapsed from a timestamp (ms) to `today`. */
export const daysSince = (ms: number, today: string) => daysBetween(pacificDate(new Date(ms)), today);

/**
 * Coarse query bound: any instant whose Pacific date is at least `days` before `today` is earlier than this.
 * (Calendar days can be a little shorter than 24h around DST, so allow two extra days; callers re-check exactly.)
 */
export const coarseCutoffMs = (nowMs: number, days: number) => nowMs - Math.max(0, days - 2) * DAY_MS;

export { DAY_MS };
