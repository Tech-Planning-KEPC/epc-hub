// Workflow module helpers: claim refs, assignment counters, events, round visibility (design.md 5.6–5.8, 6.7, 10.2).
import type { DocumentReference, Transaction } from "firebase-admin/firestore";
import type { ClaimStatus, Stage } from "../shared/constants";
import type { Actor, Assignee, Claim, ClaimEvent, ClaimEventType, ClaimRound, ReceiptEntry, UserAccount } from "../shared/types";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import type { StaffSession } from "../lib/session";
import { recheckStaffInTx } from "../lib/session";
import { notFound } from "../lib/errors";

/**
 * Assignee as stored by this module. Design 6.7 (Q25) adds role "admin_queue" for the chair stage when the
 * chair account already approved the dept stage. The shared `Assignee.role` type only lists "finance";
 * see sharedChangesNeeded.
 */
export type WorkflowAssignee = Omit<Assignee, "role"> & { role: "finance" | "admin_queue" | null };

export type ClaimDoc = Omit<Claim, "assignee"> & {
  assignee: WorkflowAssignee | null;
  /** Set by adminRestoreCancelledClaim (6.7 취소 복구). */
  lastRestore?: { by: Actor; reason: string; at: Timestamp } | null;
};

export const claimRef = (id: string) => db.doc(`claims/${id}`) as DocumentReference;
export const userRef = (accountId: string) => db.doc(`users/${accountId}`);
export const roundRef = (claimId: string, round: number) => db.doc(`claims/${claimId}/rounds/${round}`);
export const financeRoleRef = () => db.doc("roles/finance");
export const duplicateReviewRef = (claimId: string) => db.doc(`claims/${claimId}/finance/duplicateReview`);

export async function getClaimTx(tx: Transaction, claimId: string): Promise<ClaimDoc> {
  const snap = await tx.get(claimRef(claimId));
  if (!snap.exists) notFound("claim_not_found");
  return snap.data() as ClaimDoc;
}

export const REVIEW_STATUSES: ClaimStatus[] = ["dept_review", "chair_review", "finance_review"];

/** Organization lifecycle (codes module): `status` if present, else active flag. Only "active" counts as open. */
export function orgIsActive(d: { active?: boolean; status?: string; claimable?: boolean } | undefined | null): boolean {
  if (!d) return false;
  const status = d.status ?? (d.active ? "active" : "closing");
  return status === "active" && d.active !== false;
}

export const isActiveUser = (u: UserAccount | undefined | null): u is UserAccount => !!u && u.status === "active";

/** Account-recipient spec for mail events (7.2: holderRound at the time of the event). */
export const accountRecipient = (u: Pick<UserAccount, "accountId" | "holderRound">) => ({
  kind: "account" as const,
  accountId: u.accountId,
  holderRound: u.holderRound,
});

export function incOpen(tx: Transaction, accountId: string | null | undefined, by: 1 | -1) {
  if (!accountId) return;
  tx.update(userRef(accountId), { openAssignments: FieldValue.increment(by) });
}

export const union = (a: string[], ...more: (string | null | undefined)[]) => {
  const out = [...a];
  for (const x of more) if (x && !out.includes(x)) out.push(x);
  return out;
};

export function stamp(actor: Actor) {
  return { ...actor, at: Timestamp.now() };
}

export function writeEvent(
  tx: Transaction,
  claimId: string,
  ev: Omit<ClaimEvent, "at"> & { type: ClaimEventType; details?: Record<string, unknown> },
) {
  tx.create(db.collection(`claims/${claimId}/events`).doc(), { ...ev, reason: ev.reason ?? null, at: FieldValue.serverTimestamp() });
}

export function newAssignee(
  stage: Stage,
  accountId: string | null,
  opts: Partial<Pick<WorkflowAssignee, "role" | "via" | "redirectedFrom">> = {},
): WorkflowAssignee {
  return {
    stage,
    accountId,
    role: opts.role ?? null,
    via: opts.via ?? "normal",
    redirectedFrom: opts.redirectedFrom ?? null,
    since: Timestamp.now(),
  };
}

/** Run a read-only transaction to re-check the login link right before handing out a sensitive result (9.12). */
export async function recheckStaffNow(s: StaffSession): Promise<UserAccount> {
  return db.runTransaction((tx) => recheckStaffInTx(tx, s), { readOnly: true });
}

// ---------- Round visibility (10.2, 5.8) ----------

export interface RoundView {
  round: number;
  entries: ReceiptEntry[];
  departmentCode: string;
  committeeCode: string;
  totalCents: number;
  rejection: ClaimDoc["rejection"];
  isCurrent: boolean;
}

/**
 * Rounds the caller may view. Finance/admin: all. Others: the current round if they are in the claim's
 * viewerIds/currentAssigneeIds, plus past rounds whose rounds/{n}.viewerIds include them.
 * Past rounds come from claims/{id}/rounds (written on resubmit); the claim document is the current round.
 */
export async function viewableRounds(
  s: Pick<StaffSession, "accountId" | "accountType">,
  claimId: string,
  claim: ClaimDoc,
): Promise<Map<number, RoundView>> {
  const all = s.accountType === "finance" || s.accountType === "admin";
  const out = new Map<number, RoundView>();
  const past = await db.collection(`claims/${claimId}/rounds`).get();
  for (const d of past.docs) {
    const r = d.data() as ClaimRound;
    if (r.round === claim.round) continue; // the claim doc is authoritative for the current round
    if (all || (r.viewerIds ?? []).includes(s.accountId)) {
      out.set(r.round, {
        round: r.round,
        entries: r.entries ?? [],
        departmentCode: r.departmentCode,
        committeeCode: r.committeeCode,
        totalCents: r.totalCents,
        rejection: r.rejection ?? null,
        isCurrent: false,
      });
    }
  }
  if (all || claim.viewerIds?.includes(s.accountId) || claim.currentAssigneeIds?.includes(s.accountId)) {
    out.set(claim.round, {
      round: claim.round,
      entries: claim.entries ?? [],
      departmentCode: claim.departmentCode,
      committeeCode: claim.committeeCode,
      totalCents: claim.totalCents,
      rejection: claim.rejection ?? null,
      isCurrent: true,
    });
  }
  return out;
}

export const millis = (t: { toMillis(): number } | null | undefined) => (t && typeof t.toMillis === "function" ? t.toMillis() : null);
