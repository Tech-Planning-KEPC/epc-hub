// Payments module helpers (design.md 5.7, 6.4).
import type { DocumentSnapshot, Transaction } from "firebase-admin/firestore";
import type { Claim, ClaimContact, ClaimEvent, MailingAddress, Payment } from "../shared/types";
import { db } from "../lib/firebase";

/**
 * Payment document as written by this module. Adds two module-local fields to the shared Payment type:
 *  - sentOn: Pacific date of sentAt (D in 6.4; monthly CSV is by this date, 12.2)
 *  - claimNos: claim numbers of the bundled claims (for lists and weekly mail without extra reads)
 */
export interface PaymentDoc extends Payment {
  sentOn: string;
  claimNos: string[];
}

export const paymentRef = (id: string) => db.doc(`payments/${id}`);
export const claimRef = (id: string) => db.doc(`claims/${id}`);
export const contactRef = (claimId: string) => db.doc(`claims/${claimId}/private/contact`);
export const checkNumberRef = (n: string) => db.doc(`checkNumbers/${n}`);
export const financeRoleRef = () => db.doc("roles/finance");

/** Digits only, leading zeros removed (5.7). Returns null if nothing valid remains. */
export function normalizeCheckNumber(input: string): string | null {
  const s = String(input ?? "").replace(/[\s-]/g, "");
  if (!/^\d{1,15}$/.test(s)) return null;
  const n = s.replace(/^0+/, "");
  return n.length > 0 ? n : null;
}

export const emailKeyOf = (email: string) => String(email ?? "").trim().toLowerCase();

const norm = (s: string | undefined | null) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/** Comparison key for "same place to send" (8.2): pickup, or the same normalized mailing address. */
export function destinationKey(delivery: string, addr: MailingAddress | null | undefined): string {
  if (delivery !== "mail") return "pickup";
  if (!addr) return "mail:";
  return "mail:" + [addr.line1, addr.line2, addr.city, addr.state, addr.zip].map(norm).join("|");
}

export function formatAddress(addr: MailingAddress | null | undefined): string {
  if (!addr) return "";
  const l2 = addr.line2 ? ` ${addr.line2}` : "";
  return `${addr.line1}${l2}, ${addr.city}, ${addr.state} ${addr.zip}`;
}

export function bundleKey(c: Pick<Claim, "effectivePayee" | "claimantEmailKey">, contact: ClaimContact | undefined): string {
  return JSON.stringify([
    norm(c.effectivePayee?.nameEn),
    destinationKey(c.effectivePayee?.delivery, contact?.effectiveAddress ?? null),
    emailKeyOf(c.claimantEmailKey),
  ]);
}

export const millis = (t: { toMillis(): number } | null | undefined) => (t ? t.toMillis() : null);

/** Read claims by id in a transaction; throws via onMissing if any is missing. */
export async function getClaimsTx(tx: Transaction, ids: string[]): Promise<DocumentSnapshot[]> {
  if (ids.length === 0) return [];
  return tx.getAll(...ids.map(claimRef));
}

/** Append a claim event (5.8). Write-only; call after all reads. */
export function addClaimEvent(tx: Transaction, claimId: string, ev: Omit<ClaimEvent, "at"> & { at: unknown }) {
  tx.create(db.collection(`claims/${claimId}/events`).doc(), ev);
}

export const MIN_REASON = 5;
