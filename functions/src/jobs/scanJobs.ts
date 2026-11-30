// Duplicate-scan job creation (design.md 6.8 제출할 때: the scan job is created when the submit commits) and the
// daily safety net that recreates a missing job for a claim whose duplicateScan is still pending.
import type { Transaction } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { db, Timestamp } from "../lib/firebase";
import type { Claim } from "../shared/types";
import { eachIsolated, PartialFailure, type JobCtx } from "./runner";

/** A pending scan younger than this is left alone by the sweep (its job may simply not have run yet). */
export const MISSING_SCAN_GRACE_MS = 15 * 60_000;

export const scanJobId = (claimId: string, round: number) => `${claimId}_${round}`;
export const scanJobRef = (claimId: string, round: number) => db.doc(`scanJobs/${scanJobId(claimId, round)}`);

const scanJobDoc = (claimId: string, round: number, now: Timestamp) => ({
  kind: "scan" as const,
  claimId,
  round,
  attempts: 0,
  status: "queued" as const,
  createdAt: now,
});

/**
 * Write scanJobs/{claimId}_{round} inside the submit/resubmit commit transaction (a write only; no read needed,
 * so it can be called in the WRITES section). Rounds only grow, so the doc is new; `set` keeps it idempotent.
 */
export function queueScanJobInTx(tx: Transaction, claimId: string, round: number, now: Timestamp): void {
  tx.set(scanJobRef(claimId, round), scanJobDoc(claimId, round, now));
}

/**
 * Safety net: claims whose duplicateScan has been `pending` for the current round for a while but have no
 * scanJobs/{claimId}_{round} doc get one (created with `create`, so an existing job is never reset). The new doc
 * fires the scan trigger. Without this such a claim could never pass finance approval (scan_pending).
 */
export async function missingScanJobs(ctx: JobCtx) {
  const snap = await db.collection("claims").where("duplicateScan.status", "==", "pending").get();
  const out = { pending: snap.size, created: 0, failed: 0 };
  out.failed = await eachIsolated(
    snap.docs,
    async (d) => {
      const c = d.data() as Claim;
      const scan = c.duplicateScan;
      if (!scan || scan.round !== c.round) return;
      const at = scan.at?.toMillis?.() ?? 0;
      if (ctx.nowMs - at < MISSING_SCAN_GRACE_MS) return;
      const ref = scanJobRef(d.id, scan.round);
      if ((await ref.get()).exists) return;
      try {
        await ref.create(scanJobDoc(d.id, scan.round, Timestamp.now()));
        out.created++;
        logger.warn("recreated missing duplicate scan job", { claimId: d.id, round: scan.round });
      } catch (e: any) {
        if (e?.code === 6 || /already exists/i.test(String(e?.message))) return; // created meanwhile
        throw e;
      }
    },
    (d, e) => logger.warn("missing scan job repair failed", { claimId: d.id, error: e instanceof Error ? e.message : String(e) }),
  );
  if (out.failed) throw new PartialFailure(`${out.failed} missing scan job(s) could not be created`, out);
  return out;
}
