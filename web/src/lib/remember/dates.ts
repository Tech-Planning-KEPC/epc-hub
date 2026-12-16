// 9.10.2 A: the login screen's "기억할 마지막 날" (remember until) date. Pure helpers, Pacific church dates (6.4).
// Default = today + 90, allowed = tomorrow .. today + 365. Expiry = 00:00 America/Los_Angeles of the next day; the
// server cuts it to auth_time + 366 days and its returned expiry is what the screen shows.
import { addDays, isValidDateString, pacificDate, pacificMidnightMs } from "@shared/time";

export const REMEMBER_DEFAULT_DAYS = 90;
export const REMEMBER_MAX_OFFSET_DAYS = 365;

/** Today's church date ("YYYY-MM-DD", Pacific) at `nowMs`. */
export const churchToday = (nowMs: number = Date.now()) => pacificDate(new Date(nowMs));

/** The date input's min / max (tomorrow .. today + 365) and the default value (today + 90). */
export function lastDayBounds(nowMs: number = Date.now()): { min: string; max: string; fallback: string } {
  const today = churchToday(nowMs);
  return { min: addDays(today, 1), max: addDays(today, REMEMBER_MAX_OFFSET_DAYS), fallback: addDays(today, REMEMBER_DEFAULT_DAYS) };
}

/** A last day is valid when it is a real date inside the bounds (string compare works for YYYY-MM-DD). */
export function isLastDayInRange(day: string, nowMs: number = Date.now()): boolean {
  if (!isValidDateString(day)) return false;
  const { min, max } = lastDayBounds(nowMs);
  return day >= min && day <= max;
}

/** Expiry instant of a last day: 00:00 Pacific of the following day (ms), or null for a bad date. */
export function expiryOfLastDay(day: string): number | null {
  return isValidDateString(day) ? pacificMidnightMs(addDays(day, 1)) : null;
}

/**
 * The last day shown for an expiry instant (G `{끝}` and the card's 마지막 날): the Pacific date of the last
 * moment before the expiry, so 00:00 of the 16th reads as the 15th, and an expiry cut mid-day reads as that day.
 */
export function lastDayOfExpiry(expiresAtMs: number): string {
  return pacificDate(new Date(expiresAtMs - 1));
}

/** Korean date text of a "YYYY-MM-DD" (e.g. "2027년 3월 15일"). */
export function koDate(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${y}년 ${m}월 ${d}일`;
}

/** G `{끝}`: the session end as a Pacific date text, or "" when unknown. */
export function endText(sessionUntilMs: number | null | undefined): string {
  return sessionUntilMs ? koDate(lastDayOfExpiry(sessionUntilMs)) : "";
}

/**
 * D7 tab marker: the last day to carry over after a self password change = the Pacific date of the server expiry
 * minus one day (the expiry is 00:00 of the day after the chosen last day). Null when there is none.
 */
export function carriedLastDay(expiresAtMs: number | null | undefined): string | null {
  if (!expiresAtMs) return null;
  return addDays(pacificDate(new Date(expiresAtMs)), -1);
}

/** D7: register again only when the carried last day is still at least tomorrow for the new login. */
export function carriedLastDayUsable(day: string | null | undefined, nowMs: number = Date.now()): day is string {
  return !!day && isValidDateString(day) && day >= lastDayBounds(nowMs).min;
}

/** Remaining whole days until `untilMs` (ceil), never negative. */
export function daysLeft(untilMs: number, nowMs: number = Date.now()): number {
  return Math.max(0, Math.ceil((untilMs - nowMs) / 86_400_000));
}
