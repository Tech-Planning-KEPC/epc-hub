// Fixed-window rate limits stored in rateLimits/{key} (functions-only collection).
import { db, Timestamp } from "./firebase";
import { tooMany } from "./errors";
import { sha256Hex } from "./links";

export interface Limit {
  key: string; // e.g. `emailCode:addr:${email}` — hashed before use as doc id
  max: number;
  windowSeconds: number;
}

/** The only projects where dev-only switches apply (design 9.10.1 B): an exact list, never a name pattern. */
export const DEV_PROJECT_IDS: readonly string[] = ["epc-claims-dev"];

/** True only when the function runs in a listed dev project. A missing or unlisted project id counts as production. */
export function isDevProject(): boolean {
  const project = process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? "";
  return DEV_PROJECT_IDS.includes(project);
}

/**
 * Dev-only switch (design 9.13): RATE_LIMITS=off skips every request limit, so testers can try many accounts from
 * one network. Honoured only in a listed dev project; anywhere else it is ignored.
 */
export function rateLimitsOff(): boolean {
  return process.env.RATE_LIMITS === "off" && isDevProject();
}

/** Atomically count one hit against every limit; throws resource-exhausted if any is over. */
export async function hitLimits(limits: Limit[], reason = "rate_limited"): Promise<void> {
  if (rateLimitsOff()) return;
  const nowMs = Date.now();
  await db.runTransaction(async (tx) => {
    const refs = limits.map((l) => db.doc(`rateLimits/${sha256Hex(l.key).slice(0, 40)}`));
    const snaps = await Promise.all(refs.map((r) => tx.get(r)));
    const next = limits.map((l, i) => {
      const d = snaps[i].data() as { windowStart: number; count: number } | undefined;
      const windowStart = Math.floor(nowMs / 1000 / l.windowSeconds) * l.windowSeconds;
      const count = d && d.windowStart === windowStart ? d.count : 0;
      if (count >= l.max) tooMany(reason);
      return { windowStart, count: count + 1, expiresAt: Timestamp.fromMillis((windowStart + l.windowSeconds * 2) * 1000) };
    });
    refs.forEach((r, i) => tx.set(r, next[i]));
  });
}
