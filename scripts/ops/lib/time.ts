// Time limits of the ops lock and the per-run deploy grant (design 9.10.2 F "배포 순서" 3, "배포 단위", "배포 권한의 기한").
// All values are milliseconds. Every "now" used against these is a SERVER time (Firestore commit time) unless noted.

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;

/** Lease of the ops lock: 30 minutes, renewed every 10 minutes while the command runs. */
export const LEASE_MS = 30 * MINUTE;
export const RENEW_EVERY_MS = 10 * MINUTE;
/** A deploy step starts only when the lease has at least 10 minutes left at the fence (else renew first). */
export const FENCE_MIN_REMAINING_MS = 10 * MINUTE;
/** IAM condition / rules-token bound: fence time + 18 minutes (so <= leaseUntil + 8 minutes). */
export const GRANT_WINDOW_MS = 18 * MINUTE;
/** A binding that would end within 2 minutes is not written. */
export const GRANT_MIN_REMAINING_MS = 2 * MINUTE;
/** Old records without grantExpiresAt: leaseUntil + 8 minutes. */
export const GRANT_AFTER_LEASE_MS = 8 * MINUTE;
/** recovering deadline = max(grantExpiresAt, leaseUntil + 8 min) + 7 min (= leaseUntil + 15 min when grant <= lease + 8). */
export const RECOVER_EXTRA_MS = 7 * MINUTE;
/** Deploy machine clock vs. server clock (fence commit time) must differ by at most 30 seconds. */
export const MAX_CLOCK_SKEW_MS = 30 * SECOND;
/** Fence again when more than 60 seconds passed since the last fence before a cloud call. */
export const REFENCE_AFTER_MS = 60 * SECOND;
/** Rules REST access token lifetime (generateAccessToken). */
export const RULES_TOKEN_LIFETIME_S = 600;
/** Two reads of the rules release updateTime this far apart must agree (recovering / settled checks). */
export const STABILITY_INTERVAL_MS = 5 * MINUTE;

/** grantExpiresAt, or leaseUntil + 8 minutes for an old record that has none. */
export function effectiveGrantExpiresAt(lock: { grantExpiresAt: number | null; leaseUntil: number }): number {
  return lock.grantExpiresAt ?? lock.leaseUntil + GRANT_AFTER_LEASE_MS;
}

/**
 * Deadline of a `recovering` lock: max(grantExpiresAt, leaseUntil + 8 min) + 7 min. For an expired `held` lock whose
 * grants were bounded by leaseUntil + 8 min this equals the spec's "원래 기한 + 15분"; the max() keeps it safe when an
 * old record carries a later grant.
 */
export function recoverDeadline(lock: { grantExpiresAt: number | null; leaseUntil: number }): number {
  return Math.max(effectiveGrantExpiresAt(lock), lock.leaseUntil + GRANT_AFTER_LEASE_MS) + RECOVER_EXTRA_MS;
}

/** IAM condition expiry planned at a fence. */
export const plannedGrantExpiry = (fenceTime: number) => fenceTime + GRANT_WINDOW_MS;

/**
 * May a binding that ends at `expiry` be written now? It must end at least 2 minutes from `now` and no later than
 * leaseUntil + 8 minutes (always true when the fence had >= 10 minutes of lease left).
 */
export function grantWritable(expiry: number, now: number, leaseUntil: number): { ok: true } | { ok: false; reason: string } {
  if (expiry - now < GRANT_MIN_REMAINING_MS) return { ok: false, reason: "grant would end within 2 minutes" };
  if (expiry > leaseUntil + GRANT_AFTER_LEASE_MS) return { ok: false, reason: "grant would outlive leaseUntil + 8 minutes" };
  return { ok: true };
}

/** The rules token may be used only if it expires no later than fence + 18 minutes. */
export const rulesTokenUsable = (expireTime: number, fenceTime: number) => expireTime <= fenceTime + GRANT_WINDOW_MS;

export function skewOk(serverTime: number, localTime: number): boolean {
  return Math.abs(serverTime - localTime) <= MAX_CLOCK_SKEW_MS;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};
