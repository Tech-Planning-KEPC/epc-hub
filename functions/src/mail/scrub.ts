// Codes in mail events (design.md 7.2, 9.5, 9.7): claimant_email_code / notify_email_code events carry the
// 6-digit code in data.code only because the mail module cannot rebuild it from its stored hash. Jobs never copy
// it (they read the event at send time). Once every job of the event is done (sent / failed / cancelled), or the
// event ends without jobs, data.code is deleted from the event.
//
// Addresses in reset mails (design.md 9.14.3, 9.14.10 D): the "알림 수신 종료" mail of an account reset goes to the
// previous holder's addresses. Its event is marked `scrubAddresses: true` with `addressScrubDueAt` (7 days). Each job's
// address is replaced when the job ends (sent / final failure / cancelled); when no job is left open the event's `to`
// is emptied too. scrubDueAddressMails (daily, accounts/cleanup.ts) handles whatever is still open at the deadline.
import type { Transaction } from "firebase-admin/firestore";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { CODE_TYPES } from "./recheck";

export const TERMINAL_JOB_STATUSES: ReadonlySet<string> = new Set(["sent", "failed", "cancelled"]);

/** Mail types whose events may carry `scrubAddresses: true`. */
export const ADDRESS_SCRUB_TYPES: ReadonlySet<string> = new Set(["reset_notify_ended"]);
/** What a scrubbed address becomes (never a deliverable address). */
export const SCRUBBED_ADDRESS = "scrubbed@scrubbed.invalid";
export const ADDRESS_SCRUB_DAYS = 7;

/** The update that removes the code from an event. */
export const codeScrubUpdate = () => ({ "data.code": FieldValue.delete(), codeScrubbedAt: FieldValue.serverTimestamp() });

/** Fields to put on a new event (same transaction as enqueueMail) so its addresses are scrubbed later. */
export const addressScrubMark = (nowMs = Date.now()) => ({
  scrubAddresses: true,
  addressScrubDueAt: Timestamp.fromMillis(nowMs + ADDRESS_SCRUB_DAYS * 86400_000),
});

const jobAddressScrub = () => ({ address: SCRUBBED_ADDRESS, addressScrubbedAt: FieldValue.serverTimestamp() });
const eventAddressScrub = () => ({ to: [], cc: [], addressScrubbedAt: FieldValue.serverTimestamp(), addressScrubDueAt: FieldValue.delete() });

/**
 * Reads (inside `tx`, before any write) whether finishing `finishingJobId` with a terminal status leaves the
 * event with no open job. Returns a write callback to run after the caller's other writes, or null.
 * Code events: removes data.code. Address-scrub events: removes the finishing job's address, and the event's
 * recipients once no job is open.
 */
export async function planCodeScrub(
  tx: Transaction,
  type: string,
  eventId: string,
  finishingJobId: string,
): Promise<(() => void) | null> {
  const isCode = CODE_TYPES.has(type);
  const isAddr = ADDRESS_SCRUB_TYPES.has(type);
  if (!isCode && !isAddr) return null;
  const evRef = db.doc(`mailEvents/${eventId}`);
  const [ev, siblings] = await Promise.all([tx.get(evRef), tx.get(db.collection("mailJobs").where("eventId", "==", eventId))]);
  if (!ev.exists) return null;
  const open = siblings.docs.some((d) => d.id !== finishingJobId && !TERMINAL_JOB_STATUSES.has(String(d.get("status"))));
  if (isAddr) {
    if (ev.get("scrubAddresses") !== true) return null;
    return () => {
      tx.update(db.doc(`mailJobs/${finishingJobId}`), jobAddressScrub());
      if (!open) tx.update(evRef, eventAddressScrub());
    };
  }
  if (ev.get("data.code") === undefined) return null;
  if (open) return null;
  return () => tx.update(evRef, codeScrubUpdate());
}

/**
 * Deadline sweep (9.14.10 D: 7일 기한): address-scrub events past addressScrubDueAt. Open jobs that are not being sent
 * right now are cancelled; every job's address and the event's recipients are removed. A job leased for sending is left
 * for the next run (the event keeps its deadline until all jobs are scrubbed).
 */
export async function scrubDueAddressMails(nowMs = Date.now()): Promise<{ events: number; jobs: number }> {
  const due = await db.collection("mailEvents").where("addressScrubDueAt", "<=", Timestamp.fromMillis(nowMs)).limit(200).get();
  let events = 0;
  let jobs = 0;
  for (const d of due.docs) {
    const r = await db.runTransaction(async (tx) => {
      const ev = await tx.get(d.ref);
      if (!ev.exists || !ev.get("addressScrubDueAt")) return { done: false, jobs: 0 };
      const js = await tx.get(db.collection("mailJobs").where("eventId", "==", d.id));
      let n = 0;
      let leased = false;
      for (const j of js.docs) {
        const st = String(j.get("status"));
        if (st === "sending") {
          leased = true;
          continue;
        }
        if (j.get("address") === SCRUBBED_ADDRESS) continue;
        const cancel = TERMINAL_JOB_STATUSES.has(st) ? {} : { status: "cancelled", nextAttemptAt: null, lastError: "address_scrub_deadline", updatedAt: FieldValue.serverTimestamp() };
        tx.update(j.ref, { ...cancel, ...jobAddressScrub() });
        n++;
      }
      // A still-pending event expands to no recipient once `to` is empty.
      if (!leased) tx.update(d.ref, eventAddressScrub());
      return { done: !leased, jobs: n };
    });
    if (r.done) events++;
    jobs += r.jobs;
  }
  return { events, jobs };
}
