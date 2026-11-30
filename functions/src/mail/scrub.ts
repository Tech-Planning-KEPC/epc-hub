// Codes in mail events (design.md 7.2, 9.5, 9.7): claimant_email_code / notify_email_code events carry the
// 6-digit code in data.code only because the mail module cannot rebuild it from its stored hash. Jobs never copy
// it (they read the event at send time). Once every job of the event is done (sent / failed / cancelled), or the
// event ends without jobs, data.code is deleted from the event.
import type { Transaction } from "firebase-admin/firestore";
import { db, FieldValue } from "../lib/firebase";
import { CODE_TYPES } from "./recheck";

export const TERMINAL_JOB_STATUSES: ReadonlySet<string> = new Set(["sent", "failed", "cancelled"]);

/** The update that removes the code from an event. */
export const codeScrubUpdate = () => ({ "data.code": FieldValue.delete(), codeScrubbedAt: FieldValue.serverTimestamp() });

/**
 * Reads (inside `tx`, before any write) whether finishing `finishingJobId` with a terminal status leaves the
 * event with no open job. Returns a write callback to run after the caller's other writes, or null.
 */
export async function planCodeScrub(
  tx: Transaction,
  type: string,
  eventId: string,
  finishingJobId: string,
): Promise<(() => void) | null> {
  if (!CODE_TYPES.has(type)) return null;
  const evRef = db.doc(`mailEvents/${eventId}`);
  const [ev, siblings] = await Promise.all([tx.get(evRef), tx.get(db.collection("mailJobs").where("eventId", "==", eventId))]);
  if (!ev.exists || ev.get("data.code") === undefined) return null;
  const open = siblings.docs.some((d) => d.id !== finishingJobId && !TERMINAL_JOB_STATUSES.has(String(d.get("status"))));
  if (open) return null;
  return () => tx.update(evRef, codeScrubUpdate());
}
