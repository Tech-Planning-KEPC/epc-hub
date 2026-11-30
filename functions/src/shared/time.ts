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
