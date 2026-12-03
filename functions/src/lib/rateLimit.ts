import type { Transaction } from "firebase-admin/firestore";
// Fixed-window rate limits stored in rateLimits/{key} (functions-only collection).
import { db, Timestamp } from "./firebase";
import { tooMany } from "./errors";
import { sha256Hex } from "./links";
import { isDevProject } from "./env";

export { DEV_PROJECT_IDS, isDevProject } from "./env";

export interface Limit {
  key: string; // e.g. `emailCode:addr:${email}` — hashed before use as doc id
  max: number;
  windowSeconds: number;
  /** The identifier already includes a calendar date. */
  dateScoped?: boolean;
}

/**
 * Dev-only switch (design 9.13): RATE_LIMITS=off skips every request limit, so testers can try many accounts from
 * one network. Honoured only in a listed dev project; anywhere else it is ignored.
 */
export function rateLimitsOff(): boolean {
  return process.env.RATE_LIMITS === "off" && isDevProject();
}

/** Read limit counters inside the caller's transaction. Call commit only with the protected action. */
export async function prepareLimits(tx: Transaction, limits: Limit[], nowMs = Date.now()) {
  const refs = limits.map((l) => db.doc("rateLimits/" + sha256Hex(l.key).slice(0, 40)));
  const snapshots = await Promise.all(refs.map((ref) => tx.get(ref)));
  const counters = limits.map((limit, i) => {
    const d = snapshots[i].data() as { windowStart: number; count: number } | undefined;
    const windowStart = limit.dateScoped ? 0 : Math.floor(nowMs / 1000 / limit.windowSeconds) * limit.windowSeconds;
    const count = d && d.windowStart === windowStart ? d.count : 0;
    return { windowStart, count: count + 1, expiresAt: Timestamp.fromMillis(limit.dateScoped ? nowMs + limit.windowSeconds * 1000 : (windowStart + limit.windowSeconds * 2) * 1000) };
  });
  return {
    over: counters.some((c, i) => c.count > limits[i].max),
    commit: () => refs.forEach((ref, i) => tx.set(ref, counters[i])),
  };
}

/** Atomically count one hit against every limit; throws resource-exhausted if any is over. */
export async function hitLimits(limits: Limit[], reason = "rate_limited"): Promise<void> {
  if (rateLimitsOff()) return;
  await db.runTransaction(async (tx) => {
    const result = await prepareLimits(tx, limits);
    if (result.over) tooMany(reason);
    result.commit();
  });
}
