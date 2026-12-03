// Pacific calendar-date helpers (design.md 6.4, 7.4). Dates are "YYYY-MM-DD" strings in America/Los_Angeles.
import { TIME_ZONE } from "./constants";

export function pacificDate(d: Date): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/** Add whole calendar days to a YYYY-MM-DD date (DST-safe: pure calendar arithmetic). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

export function isValidDateString(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** Pacific year of a date, used for claim numbers. */
export function pacificYear(d: Date): number {
  return Number(pacificDate(d).slice(0, 4));
}

/** Pacific wall-clock "HH:MM" of an instant. */
function pacificHourMinute(ms: number): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
}

/** UTC milliseconds of 00:00 Pacific time on a "YYYY-MM-DD" date (DST-safe: midnight always exists in PT). */
export function pacificMidnightMs(date: string): number {
  if (!isValidDateString(date)) throw new Error("invalid date");
  const [y, m, d] = date.split("-").map(Number);
  // Pacific is UTC-7 (PDT) or UTC-8 (PST): midnight PT is 07:00 or 08:00 UTC of the same calendar date.
  for (const h of [7, 8]) {
    const t = Date.UTC(y, m - 1, d, h);
    if (pacificDate(new Date(t)) === date && pacificHourMinute(t) === "00:00") return t;
  }
  throw new Error("pacific midnight not found");
}

/**
 * 9.14.10 F: a redirect with 끝나는 날 `endsOn` (inclusive Pacific date) stops at the start of the NEXT Pacific day.
 * Returns that instant in UTC ms, or null when there is no end date.
 */
export function redirectEndsAtMs(endsOn: string | null | undefined): number | null {
  return endsOn ? pacificMidnightMs(addDays(endsOn, 1)) : null;
}

/**
 * UTC milliseconds of a Pacific wall-clock time on a "YYYY-MM-DD" date (DST-safe for times that exist on that day,
 * i.e. anything outside 02:00-03:00 on the spring-forward day).
 */
export function pacificWallClockMs(date: string, hour: number, minute = 0): number {
  if (!isValidDateString(date)) throw new Error("invalid date");
  const [y, m, d] = date.split("-").map(Number);
  const want = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  for (const off of [7, 8]) {
    const t = Date.UTC(y, m - 1, d, hour + off, minute);
    if (pacificDate(new Date(t)) === date && pacificHourMinute(t) === want) return t;
  }
  throw new Error("pacific wall clock time not found");
}
