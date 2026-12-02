// Fixed-window rate limits stored in rateLimits/{key} (functions-only collection).
import { db, Timestamp } from "./firebase";
import { tooMany } from "./errors";
import { sha256Hex } from "./links";

export interface Limit {
  key: string; // e.g. `emailCode:addr:${email}` — hashed before use as doc id
  max: number;
  windowSeconds: number;
}

/**
 * Dev-only switch (design 7.2 환경 보호): RATE_LIMITS=off skips every request limit, so testers can try many
 * accounts from one network. Honoured only in a project whose id ends in "-dev"; anywhere else it is ignored.
 */
export function rateLimitsOff(): boolean {
  const project = process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? "";
  return process.env.RATE_LIMITS === "off" && project.endsWith("-dev");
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
