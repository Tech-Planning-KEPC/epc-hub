// Submit lock (design.md 6.5 초안 버전과 제출 잠금). A submit/resubmit run takes the lock (15 min), pins the draft
// version and its open slots, and the final commit verifies it still owns the lock and the version is unchanged.
import type { Transaction } from "firebase-admin/firestore";
import { db, Timestamp } from "../lib/firebase";
import { precondition } from "../lib/errors";
import { randomId } from "../lib/links";
import { draftRef, isLocked, loadDraftInTx, slotsCol } from "./drafts";
import type { DraftDoc, DraftKind, SlotDoc } from "./types";

export const LOCK_MINUTES = 15;

export interface AcquiredLock {
  lockId: string;
  version: number;
  draft: DraftDoc;
  slots: Map<string, SlotDoc & { slotId: string }>;
}

export async function acquireLock(uid: string, draftId: string, kinds: DraftKind[], expectedDraftVersion?: number): Promise<AcquiredLock | { submitted: DraftDoc }> {
  return db.runTransaction(async (tx) => {
    const d = await loadDraftInTx(tx, uid, draftId, kinds);
    if (d.status === "submitted") return { submitted: d };
    if (d.status !== "open") precondition("draft_expired");
    if (expectedDraftVersion !== undefined && d.version !== expectedDraftVersion) precondition("draft_changed");
    if (isLocked(d)) precondition("submit_in_progress");
    const slotSnaps = await tx.get(slotsCol(draftId).where("status", "==", "open"));
    const lockId = `l_${randomId(12)}`;
    tx.update(draftRef(draftId), {
      lock: { lockId, version: d.version, expiresAt: Timestamp.fromMillis(Date.now() + LOCK_MINUTES * 60_000) },
    });
    const slots = new Map(slotSnaps.docs.map((s) => [s.id, { ...(s.data() as SlotDoc), slotId: s.id }]));
    return { lockId, version: d.version, draft: d, slots };
  });
}

/** In the commit transaction: the lock is still ours, unexpired, and the draft version is the pinned one. */
export function assertLockOwned(d: DraftDoc, lockId: string, version: number) {
  if (d.status !== "open") precondition("draft_submitted");
  if (!d.lock || d.lock.lockId !== lockId || d.lock.expiresAt.toMillis() <= Date.now()) precondition("submit_lock_lost");
  if (d.version !== version || d.lock.version !== version) precondition("draft_changed");
}

export function releaseLockInTx(tx: Transaction, draftId: string, extra: Record<string, unknown> = {}) {
  tx.update(draftRef(draftId), { lock: null, ...extra });
}

/**
 * Release our own lock right away after a rejection so the claimant can fix and retry (6.5).
 * Never writes to a draft that is being cleaned or already deleted (6.9.8 step 2).
 */
export async function releaseLock(draftId: string, lockId: string): Promise<void> {
  await db
    .runTransaction(async (tx) => {
      const d = (await tx.get(draftRef(draftId))).data();
      if (d && d.status !== "cleaning" && d.lock?.lockId === lockId) releaseLockInTx(tx, draftId);
    })
    .catch(() => undefined);
}
