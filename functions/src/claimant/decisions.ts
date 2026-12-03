// Submit decisions and duplicate-rejection limits (design.md 6.8 중복 거부 한도).
// - The submission key binds draft id, draft version, the files' original hashes + generations, and the form.
//   The same key returns the stored decision without charging again; any change makes a new key.
// - Limits per charged rejection: draft 5, email 10, IP 30, church 300 (Pacific date). All four are charged together.
// - Exemption: adding only reasons to cards rejected for ② in the immediately previous decision (nothing else
//   changed) is not charged.
import type { DocumentReference, Transaction } from "firebase-admin/firestore";
import { db, Timestamp } from "../lib/firebase";
import { sha256Hex } from "../lib/links";
import type { ReservationConflict } from "../duplicates/reserve";
import type { NormalizedForm } from "./form";
import type { DraftDoc, LastDecision, SubmitDecisionDoc } from "./types";

export const REJECT_LIMITS = { draft: 5, email: 10, ip: 30, church: 300 } as const;

export interface FileFact {
  ref: string; // "s:<slotId>" | "f:<fileId>"
  sha: string;
  generation: string;
}

export function submissionSignatures(draftId: string, version: number, form: NormalizedForm, files: FileFact[]) {
  const sortedFiles = [...files].sort((a, b) => a.ref.localeCompare(b.ref));
  const key = sha256Hex(JSON.stringify({ draftId, version, form, files: sortedFiles }));
  const formNoExceptions = { ...form, receipts: form.receipts.map((r) => ({ ...r, exceptionReason: null })) };
  const restSig = sha256Hex(JSON.stringify({ draftId, version, form: formNoExceptions, files: sortedFiles }));
  return { key: `k_${key.slice(0, 48)}`, restSig };
}

export const decisionRef = (key: string) => db.doc(`submitDecisions/${key}`) as DocumentReference<SubmitDecisionDoc>;

interface Counter {
  ref: DocumentReference;
  count: number;
}

export interface LimitState {
  draftCount: number;
  email: Counter;
  ip: Counter;
  church: Counter;
  today: string;
}

const limitRef = (kind: string, id: string, today: string) =>
  db.doc(`claimantLimits/${kind}_${sha256Hex(id).slice(0, 32)}_${today}`);

/** Reads only (call before any write in the transaction). */
export async function readRejectLimits(tx: Transaction, d: DraftDoc, emailKey: string, ip: string, today: string): Promise<LimitState> {
  const refs = [limitRef("email", emailKey, today), limitRef("ip", ip, today), limitRef("church", "all", today)];
  const snaps = await Promise.all(refs.map((r) => tx.get(r)));
  const c = (i: number): Counter => ({ ref: refs[i], count: Number(snaps[i].data()?.count ?? 0) });
  return { draftCount: d.rejectCount ?? 0, email: c(0), ip: c(1), church: c(2), today };
}

export function isExempt(d: DraftDoc, form: NormalizedForm, restSig: string, conflicts: ReservationConflict[]): boolean {
  const last = d.lastDecision;
  if (!last || last.restSig !== restSig) return false;
  const now = Object.fromEntries(form.receipts.map((r) => [r.receiptId, r.exceptionReason]));
  const changed = form.receipts.map((r) => r.receiptId).filter((rid) => (last.exceptions[rid] ?? null) !== (now[rid] ?? null));
  if (!changed.length) return false;
  if (!changed.every((rid) => last.sameInfoCards.includes(rid) && !!now[rid])) return false;
  return conflicts.every((c) => (c.kind === "same_info" || c.kind === "same_info_in_claim") && !!now[c.receiptId]);
}

export function overLimit(l: LimitState): boolean {
  return (
    l.draftCount >= REJECT_LIMITS.draft ||
    l.email.count >= REJECT_LIMITS.email ||
    l.ip.count >= REJECT_LIMITS.ip ||
    l.church.count >= REJECT_LIMITS.church
  );
}

/** Writes for a duplicate rejection: decision record, counters (if charged), draft lastDecision. */
export function writeRejection(
  tx: Transaction,
  args: {
    draftRef: DocumentReference;
    draft: DraftDoc;
    draftId: string;
    key: string;
    restSig: string;
    form: NormalizedForm;
    conflicts: ReservationConflict[];
    charged: boolean;
    limits: LimitState;
  },
) {
  const at = Timestamp.now();
  const expiresAt = Timestamp.fromMillis(at.toMillis() + 3 * 86400_000);
  const decision: SubmitDecisionDoc = {
    draftId: args.draftId,
    result: "rejected",
    claimId: null,
    round: null,
    conflicts: args.conflicts.map((c) => ({ receiptId: c.receiptId, kind: c.kind, ...(c.sameReceipt ? { sameReceipt: true as const } : {}) })),
    charged: args.charged,
    at,
  };
  tx.set(decisionRef(args.key), { ...decision, expiresAt });
  if (args.charged) {
    for (const c of [args.limits.email, args.limits.ip, args.limits.church]) {
      tx.set(c.ref, { count: c.count + 1, date: args.limits.today, expiresAt });
    }
  }
  const lastDecision: LastDecision = {
    key: args.key,
    restSig: args.restSig,
    exceptions: Object.fromEntries(args.form.receipts.map((r) => [r.receiptId, r.exceptionReason])),
    sameInfoCards: args.conflicts.filter((c) => c.kind === "same_info" || c.kind === "same_info_in_claim").map((c) => c.receiptId),
  };
  tx.update(args.draftRef, {
    lock: null,
    lastDecision,
    rejectCount: (args.draft.rejectCount ?? 0) + (args.charged ? 1 : 0),
  });
}

/**
 * Submission quota (10.3 요청 제한: 같은 익명 UID 1시간 5건, 같은 IP 하루 30건 제출). Counts accepted submissions,
 * read and incremented inside the commit transaction so parallel submits cannot exceed it.
 */
export const SUBMIT_QUOTA = { uidPerHour: 5, ipPerDay: 30 } as const;

export async function readSubmitQuota(tx: Transaction, uid: string, ip: string, today: string) {
  const hour = Math.floor(Date.now() / 3600_000);
  const refs = [limitRef("submit_uid", uid, String(hour)), limitRef("submit_ip", ip, today)];
  const snaps = await Promise.all(refs.map((r) => tx.get(r)));
  const counts = snaps.map((s) => Number(s.data()?.count ?? 0));
  return {
    over: counts[0] >= SUBMIT_QUOTA.uidPerHour || counts[1] >= SUBMIT_QUOTA.ipPerDay,
    commit() {
      const expiresAt = Timestamp.fromMillis(Date.now() + 2 * 86400_000);
      refs.forEach((r, i) => tx.set(r, { count: counts[i] + 1, expiresAt }));
    },
  };
}
