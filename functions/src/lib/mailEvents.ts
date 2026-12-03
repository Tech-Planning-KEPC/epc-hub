// Enqueue a mail event inside the state-change transaction (design.md 7.2 step 1).
// The mail module (functions/src/mail) expands events into per-address mailJobs and sends them.
import type { Transaction } from "firebase-admin/firestore";
import type { MailRecipient } from "../shared/types";
import { db, FieldValue, Timestamp } from "./firebase";

export interface NewMailEvent {
  type: string; // template key (functions/src/mail/templates.ts)
  claimId?: string | null;
  paymentId?: string | null;
  to: MailRecipient[];
  cc?: MailRecipient[];
  data?: Record<string, unknown>; // never put link tokens or addresses of claimants' homes here
  /** If set, the event id is derived from it, making the enqueue idempotent (e.g. `deposit_reminder:{payId}:{n}`). */
  dedupeKey?: string | null;
  /** 7.5.1 D: do not send before this instant (ms). Jobs wait (nextAttemptAt + mail_send intent) until then. */
  notBefore?: number | null;
}

export function enqueueMail(tx: Transaction, ev: NewMailEvent, options?: { createOnly: true }): string {
  const ref = ev.dedupeKey
    ? db.collection("mailEvents").doc(ev.dedupeKey.replace(/[\/]/g, "_"))
    : db.collection("mailEvents").doc();
  const doc = {
    type: ev.type,
    claimId: ev.claimId ?? null,
    paymentId: ev.paymentId ?? null,
    to: ev.to,
    cc: ev.cc ?? [],
    data: ev.data ?? {},
    dedupeKey: ev.dedupeKey ?? null,
    status: "pending",
    ...(ev.notBefore ? { notBefore: Timestamp.fromMillis(ev.notBefore) } : {}),
    createdAt: FieldValue.serverTimestamp(),
  };
  // With a dedupeKey, a second enqueue must be a no-op; callers in a tx should check existence first if needed.
  if (ev.dedupeKey && !options?.createOnly) tx.set(ref, doc, { merge: false });
  else tx.create(ref, doc);
  return ref.id;
}
