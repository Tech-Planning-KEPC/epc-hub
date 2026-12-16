// Shared test vectors of the session judgment (design 9.10.2 C / H). The rules tests (tests/rules) and the server
// tests (functions/test/lib/sessionJudgment.test.ts) run THE SAME list: firestore.rules sessionAlive() and
// lib/session.ts judgeSession() must agree on every row.
//
// Times are relative so the rows stay valid on any day:
//   auth_time       = nowSec - authAgoSec            (integer seconds; `nonInt` adds 0.5)
//   rememberUntil   = { [auth_time]: now + rememberInMs }   (negative = an end mark / passed expiry)
//   sessionsEndedAt = auth_time*1000 + endedOffsetMs (exact: the boundary is compared in milliseconds)
// Time-relative values keep a margin of at least a minute (the rules see request.time, not the test clock).

export type VectorExpect =
  | "allow"
  | "session_expired"
  | "remember_expired"
  | "session_released"
  | "login_not_active"
  | "password_change_required";

export interface VectorDevice {
  /** device bound to this session's key */
  endReason: string | null;
  expiresInMs: number;
}

export interface SessionVector {
  name: string;
  accountType: "dept" | "chair" | "finance" | "admin";
  status?: "active" | "retired";
  authAgoSec: number;
  nonInt?: boolean;
  rememberInMs?: number;
  endedOffsetMs?: number;
  mustChange?: boolean;
  /** device docs (server reason lookup only; the rules never read them) */
  devices?: VectorDevice[];
  expect: VectorExpect;
  /** expected sessionUntil when allowed: the key value or auth_time + 30 days */
  until?: "remember" | "30d";
}

const DAY = 86400;
const MIN = 60_000;

export const SESSION_VECTORS: SessionVector[] = [
  { name: "no key: 29 days after login is valid", accountType: "dept", authAgoSec: 29 * DAY, expect: "allow", until: "30d" },
  { name: "no key: 30 days + 2 minutes after login is refused", accountType: "dept", authAgoSec: 30 * DAY + 120, expect: "session_expired" },
  { name: "remembered: day 31 is still valid (key decides alone)", accountType: "dept", authAgoSec: 31 * DAY, rememberInMs: DAY * 1000, expect: "allow", until: "remember" },
  { name: "remembered: before expiry", accountType: "chair", authAgoSec: 3600, rememberInMs: 30 * DAY * 1000, expect: "allow", until: "remember" },
  {
    name: "remembered: expired key, device expired -> remember_expired",
    accountType: "dept",
    authAgoSec: 40 * DAY,
    rememberInMs: -5 * MIN,
    devices: [{ endReason: null, expiresInMs: -5 * MIN }],
    expect: "remember_expired",
  },
  {
    name: "remembered: expired key, device swept as expired -> remember_expired",
    accountType: "dept",
    authAgoSec: 40 * DAY,
    rememberInMs: -5 * MIN,
    devices: [{ endReason: "expired", expiresInMs: -5 * MIN }],
    expect: "remember_expired",
  },
  {
    name: "end mark within 30 days: released device -> session_released (no fallback to 30 days)",
    accountType: "dept",
    authAgoSec: 3600,
    rememberInMs: -2 * MIN,
    devices: [{ endReason: "released", expiresInMs: 30 * DAY * 1000 }],
    expect: "session_released",
  },
  { name: "end mark, device moved away by a rebind (no doc on the key) -> session_released", accountType: "finance", authAgoSec: 3600, rememberInMs: -2 * MIN, expect: "session_released" },
  { name: "boundary: auth_time*1000 == sessionsEndedAt + 2000 is refused", accountType: "dept", authAgoSec: 3600, endedOffsetMs: -2000, expect: "session_released" },
  { name: "boundary: 1 ms past the margin is allowed", accountType: "dept", authAgoSec: 3600, endedOffsetMs: -2001, expect: "allow", until: "30d" },
  { name: "boundary: login in the commit second is refused", accountType: "dept", authAgoSec: 3600, endedOffsetMs: 0, expect: "session_released" },
  { name: "boundary: login 1 s after the commit is refused (2 s margin)", accountType: "dept", authAgoSec: 3600, endedOffsetMs: -1000, expect: "session_released" },
  { name: "boundary: login 3 s after the commit is allowed", accountType: "chair", authAgoSec: 3600, endedOffsetMs: -3000, expect: "allow", until: "30d" },
  { name: "boundary: session older than the commit is refused even with a remembered key", accountType: "dept", authAgoSec: 3600, rememberInMs: 30 * DAY * 1000, endedOffsetMs: 60_000, expect: "session_released" },
  { name: "admin: the map is ignored (31 days refused despite a key)", accountType: "admin", authAgoSec: 31 * DAY, rememberInMs: DAY * 1000, expect: "session_expired" },
  { name: "admin: an end mark is ignored too (30-day rule)", accountType: "admin", authAgoSec: 3600, rememberInMs: -2 * MIN, expect: "allow", until: "30d" },
  { name: "admin: the boundary applies", accountType: "admin", authAgoSec: 3600, endedOffsetMs: 0, expect: "session_released" },
  { name: "non-integer auth_time is refused", accountType: "dept", authAgoSec: 3600, nonInt: true, expect: "session_expired" },
  { name: "retired login with a remembered key is refused", accountType: "dept", status: "retired", authAgoSec: 3600, rememberInMs: 30 * DAY * 1000, expect: "login_not_active" },
  { name: "mustChange login stays blocked even when remembered", accountType: "dept", authAgoSec: 3600, rememberInMs: 30 * DAY * 1000, mustChange: true, expect: "password_change_required" },
];

/** Concrete values of a vector at `nowMs`. */
export function vectorValues(v: SessionVector, nowMs: number) {
  const nowSec = Math.floor(nowMs / 1000);
  const authTime = nowSec - v.authAgoSec + (v.nonInt ? 0.5 : 0);
  const key = String(Math.floor(authTime));
  return {
    authTime,
    key,
    rememberUntilMs: v.rememberInMs === undefined ? null : nowMs + v.rememberInMs,
    sessionsEndedAtMs: v.endedOffsetMs === undefined ? null : Math.floor(authTime) * 1000 + v.endedOffsetMs,
  };
}
