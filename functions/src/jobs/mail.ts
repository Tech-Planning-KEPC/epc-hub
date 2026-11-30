// Idempotent mail enqueue for the jobs module (design.md 7.4 "한 번만 처리해야 하는 일은 일 단위 키로 막는다").
// lib/mailEvents.enqueueMail with a dedupeKey uses tx.set, which would reset an already-expanded event to pending
// (and send it again). So jobs always read the event doc first and only enqueue when it does not exist yet.
import type { Transaction } from "firebase-admin/firestore";
import { db } from "../lib/firebase";
import { enqueueMail, type NewMailEvent } from "../lib/mailEvents";

/** Same id rule as lib/mailEvents.enqueueMail. */
export const mailEventIdOf = (dedupeKey: string) => dedupeKey.replace(/[\/]/g, "_");
export const mailEventRef = (dedupeKey: string) => db.collection("mailEvents").doc(mailEventIdOf(dedupeKey));

export type KeyedMailEvent = NewMailEvent & { dedupeKey: string };

/** Read step (call before any write in the transaction). */
export async function mailEventExists(tx: Transaction, dedupeKey: string): Promise<boolean> {
  return (await tx.get(mailEventRef(dedupeKey))).exists;
}

/** Enqueue in its own transaction unless an event with this dedupe key already exists. Returns true if enqueued. */
export async function enqueueOnce(ev: KeyedMailEvent): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    if (await mailEventExists(tx, ev.dedupeKey)) return false;
    enqueueMail(tx, ev);
    return true;
  });
}
