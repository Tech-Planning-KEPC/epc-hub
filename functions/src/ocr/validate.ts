// Result validation (design.md 6.9.5). Only fields that pass are returned and stored.
//   multipleReceipts true     -> all three empty
//   total    exact string -> cents (8.1 conversion), 0.01..99,999.99, currency explicitly USD
//   date     a real date, not after today (Pacific), within 2 years
//   merchant trimmed, control chars removed, 1..100 chars, non-empty after 6.8 normalisation; original spelling kept
import { parseDollarsToCents } from "../shared/money";
import { normalizeMerchant } from "../shared/merchant";
import { isValidDateString, pacificDate } from "../shared/time";
import { LIMITS } from "../shared/constants";
import type { OcrResultValues, ReadOutcome } from "./model";
import { TXN_ID_TYPES, type TxnIdType } from "../lib/txnMatch";

/** Fields of the fixed response schema (6.9.4); anything else is dropped. */
export interface InferFields {
  totalAmount: string | null;
  currency: string | null;
  date: string | null;
  merchant: string | null;
  multipleReceipts: boolean;
  /**
   * 1.17 transaction fields: present only when the request asked for them (txn: true). Raw model values: checked by
   * lib/txnMatch.normalizeTxn in suggestReceiptFields, hashed at once, never returned to a browser.
   */
  transactionIds?: Partial<Record<TxnIdType, string | null>> | null;
  paymentTime?: string | null;
  cardLast4?: string | null;
  cardLast4Basis?: string | null;
}


export function validTotal(amount: unknown, currency: unknown): number | null {
  if (typeof amount !== "string" || typeof currency !== "string") return null;
  if (currency.trim().toUpperCase() !== "USD") return null;
  const cents = parseDollarsToCents(amount);
  if (cents === null || cents < 1 || cents > LIMITS.maxReceiptCents) return null;
  return cents;
}

export function validDate(date: unknown, nowMs: number): string | null {
  if (typeof date !== "string" || !isValidDateString(date)) return null;
  const today = pacificDate(new Date(nowMs));
  if (date > today) return null;
  // "within 2 years": not before the same calendar day two years ago (Feb 29 -> Mar 1).
  const [y, m, d] = today.split("-").map(Number);
  const floor = new Date(Date.UTC(y - 2, m - 1, d)).toISOString().slice(0, 10);
  if (date < floor) return null;
  return date;
}

// eslint-disable-next-line no-control-regex
const esc = (c: number) => "\\u" + c.toString(16).padStart(4, "0");
const CONTROL = new RegExp(`[${[[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2064], [0xfeff, 0xfeff]].map(([a, b]) => `${esc(a)}-${esc(b)}`).join("")}]`, "g");

export function validMerchant(m: unknown): string | null {
  if (typeof m !== "string") return null;
  const s = m.replace(CONTROL, "").trim().replace(/\s+/g, " ");
  if (s.length < 1 || s.length > 100) return null;
  if (!normalizeMerchant(s)) return null;
  return s;
}

/**
 * Pick the schema fields out of an untrusted object (no other field survives). With `txn` the transaction fields are
 * picked too (a wrong type there only empties that field); without it they are dropped even if the model sent them.
 */
export function pickFields(x: unknown, txn = false): InferFields | null {
  if (!x || typeof x !== "object" || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  const strOrNull = (v: unknown) => (v === null || v === undefined ? null : typeof v === "string" ? v : undefined);
  const f = {
    totalAmount: strOrNull(o.totalAmount),
    currency: strOrNull(o.currency),
    date: strOrNull(o.date),
    merchant: strOrNull(o.merchant),
    multipleReceipts: o.multipleReceipts === undefined ? false : o.multipleReceipts,
  };
  if (Object.values(f).some((v) => v === undefined)) return null;
  if (typeof f.multipleReceipts !== "boolean") return null;
  if (!txn) return f as InferFields;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  let ids: InferFields["transactionIds"] = null;
  const t = o.transactionIds;
  if (t && typeof t === "object" && !Array.isArray(t)) {
    ids = {};
    for (const k of TXN_ID_TYPES) {
      const v = str((t as Record<string, unknown>)[k]);
      if (v !== null) ids[k] = v;
    }
  }
  return { ...(f as InferFields), transactionIds: ids, paymentTime: str(o.paymentTime), cardLast4: str(o.cardLast4), cardLast4Basis: str(o.cardLast4Basis) };
}

export function validateResult(fields: InferFields, nowMs: number): { outcome: ReadOutcome; values: OcrResultValues } {
  if (fields.multipleReceipts) return { outcome: "unreadable", values: { totalCents: null, receiptDate: null, merchant: null } };
  const values: OcrResultValues = {
    totalCents: validTotal(fields.totalAmount, fields.currency),
    receiptDate: validDate(fields.date, nowMs),
    merchant: validMerchant(fields.merchant),
  };
  const n = [values.totalCents, values.receiptDate, values.merchant].filter((v) => v !== null).length;
  return { outcome: n === 3 ? "ok" : n === 0 ? "unreadable" : "partial", values };
}
