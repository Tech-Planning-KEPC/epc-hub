// mailWorker body (design.md 7.4): expand missed events, reclaim expired leases, process due jobs.
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { expandEvent } from "./expand";
import { processJob, type ProcessOutcome } from "./send";
import { planCodeScrub } from "./scrub";

const BATCH = 200;

/**
 * A job still `sending` after its lease expired: the function died, maybe after SMTP accepted it.
 * First time → `unknown` and try once more (accepting a possible duplicate); second time → `failed`.
 */
export async function reclaimExpiredLeases(now = Date.now()): Promise<number> {
  const q = await db
    .collection("mailJobs")
    .where("status", "==", "sending")
    .where("leaseExpiresAt", "<=", Timestamp.fromMillis(now))
    .limit(BATCH)
    .get();
  let n = 0;
  for (const d of q.docs) {
    const leaseId = d.get("leaseId");
    const changed = await db.runTransaction(async (tx) => {
      const cur = (await tx.get(d.ref)).data();
      if (!cur || cur.status !== "sending" || cur.leaseId !== leaseId) return false;
      if (((cur.leaseExpiresAt as Timestamp | null)?.toMillis() ?? 0) > now) return false;
      const base = { leaseId: null, leaseExpiresAt: null, updatedAt: FieldValue.serverTimestamp() };
      if (cur.unknownRetried) {
        const scrub = await planCodeScrub(tx, String(cur.type), String(cur.eventId), d.id);
        tx.update(d.ref, { ...base, status: "failed", nextAttemptAt: null, lastError: "unknown_after_retry" });
        scrub?.();
      } else {
        tx.update(d.ref, { ...base, status: "unknown", unknownRetried: true, nextAttemptAt: Timestamp.fromMillis(now), lastError: "lease_expired" });
      }
      return true;
    });
    if (changed) n++;
  }
  return n;
}

/** Events the trigger did not expand (e.g. trigger failure). Small grace period so we don't race the trigger. */
export async function expandMissedEvents(now = Date.now(), graceMs = 60_000): Promise<number> {
  const q = await db
    .collection("mailEvents")
    .where("status", "==", "pending")
    .where("createdAt", "<=", Timestamp.fromMillis(now - graceMs))
    .limit(BATCH)
    .get();
  for (const d of q.docs) await expandEvent(d.id);
  return q.size;
}

export async function processDueJobs(now = Date.now()): Promise<Record<ProcessOutcome, number>> {
  const q = await db
    .collection("mailJobs")
    .where("status", "in", ["queued", "retry", "unknown"])
    .where("nextAttemptAt", "<=", Timestamp.fromMillis(now))
    .orderBy("nextAttemptAt")
    .limit(BATCH)
    .get();
  const counts = { sent: 0, retry: 0, failed: 0, cancelled: 0, not_leased: 0, lease_lost: 0 } as Record<ProcessOutcome, number>;
  for (const d of q.docs) counts[await processJob(d.id)]++;
  return counts;
}

export async function runMailWorker(now = Date.now()) {
  const reclaimed = await reclaimExpiredLeases(now);
  const expanded = await expandMissedEvents(now);
  const processed = await processDueJobs(Date.now());
  return { reclaimed, expanded, processed };
}
