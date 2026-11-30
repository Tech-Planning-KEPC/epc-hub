// Retry schedule and SMTP error classification (design.md 7.2 step 4 결과 상태).
import { TIME_ZONE } from "../shared/constants";
import { addDays, pacificDate } from "../shared/time";

/** After the n-th failed attempt (1-based): 5 min, 30 min, 2 h, then next day 08:00 PT. Beyond that: failed. */
export const MAX_ATTEMPTS = 5;

function offsetMinutes(at: Date): number {
  const part = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, timeZoneName: "shortOffset" })
    .formatToParts(at)
    .find((p) => p.type === "timeZoneName")?.value; // e.g. "GMT-8"
  const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(part ?? "");
  if (!m) return 0;
  const v = Number(m[2]) * 60 + Number(m[3] ?? 0);
  return m[1] === "-" ? -v : v;
}

/** 08:00 America/Los_Angeles on the Pacific day after `now` (DST-safe). */
export function nextDay0800Pacific(now: Date): Date {
  const [y, mo, d] = addDays(pacificDate(now), 1).split("-").map(Number);
  const guess = new Date(Date.UTC(y, mo - 1, d, 16)); // 08:00 PST, used only to find that day's offset
  return new Date(Date.UTC(y, mo - 1, d, 8) - offsetMinutes(guess) * 60_000);
}

/** When to try again after `attempts` failures, or null if retries are used up. */
export function nextAttemptAfter(attempts: number, now: Date): Date | null {
  switch (attempts) {
    case 1:
      return new Date(now.getTime() + 5 * 60_000);
    case 2:
      return new Date(now.getTime() + 30 * 60_000);
    case 3:
      return new Date(now.getTime() + 2 * 3600_000);
    case 4:
      return nextDay0800Pacific(now);
    default:
      return null;
  }
}

export type FailureKind = "permanent" | "transient";

/**
 * Permanent: the server rejected the recipient or message (5xx), except Gmail's daily-quota 550 5.4.5 which is
 * transient (하루 한도 초과). Network errors, timeouts, 4xx and auth problems are transient.
 * Returns a short code safe to store (no message text, which might echo addresses or credentials).
 */
export function classifySendError(e: unknown): { kind: FailureKind; code: string } {
  const err = (e ?? {}) as { responseCode?: number; code?: string; response?: string };
  const rc = typeof err.responseCode === "number" ? err.responseCode : null;
  const resp = typeof err.response === "string" ? err.response : "";
  if (rc === 550 && /5\.4\.5|quota|limit/i.test(resp)) return { kind: "transient", code: "smtp_quota" };
  if (rc != null && rc >= 500 && rc < 600) return { kind: "permanent", code: `smtp_${rc}` };
  if (err.code === "EENVELOPE") return { kind: "permanent", code: "envelope_rejected" };
  if (rc != null) return { kind: "transient", code: `smtp_${rc}` };
  if (typeof err.code === "string" && /^[A-Z_]{2,20}$/.test(err.code)) return { kind: "transient", code: err.code.toLowerCase() };
  return { kind: "transient", code: "send_error" };
}
