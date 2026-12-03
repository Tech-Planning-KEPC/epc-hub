// Own-claim duplicate matching (design.md 6.10 본인 청구 중복 확인). Shared by the drafting-time check
// (checkOwnDuplicates, ownCheck.ts) and the submit/resubmit transaction (ownSubmit.ts), so both use the same
// normalization, the same strong/weak rule and the same read budget.
//
// Only receiptMetaKeys/{date_amount}/members of the SAME claimant email key (server-stored key of the draft/claim)
// with status "active" are read. Other people's members are never queried here (Q33, Q37).
import type { DocumentReference, DocumentSnapshot, Query, QuerySnapshot, Transaction } from "firebase-admin/firestore";
import type { ClaimStatus } from "../shared/constants";
import type { Claim, ReceiptEntry } from "../shared/types";
import { pacificDate } from "../shared/time";
import { db } from "../lib/firebase";
import { refs } from "./keys";
import type { MemberDoc } from "./model";

/** Read budget and output sizes (6.10 처리 흐름 3, 4; 5.9 duplicateRefs). */
export const OWN_DUP = {
  /** Cards per checkOwnDuplicates call. */
  cardsMax: 20,
  /** Own members read per date_amount key (the 21st only says "truncated"). */
  membersPerKey: 21,
  /** Distinct claim documents read per call. */
  claimDocsMax: 50,
  /** Members + claim documents per call (work cap; billing is measured separately). */
  budget: 250,
  /** Matches returned per card, and refs stored per receipt. */
  matchesPerCard: 5,
  /** File documents read per submit to pin generations of strong refs (comparison needs them). */
  fileReadsMax: 100,
} as const;

export const featuresRef = () => db.doc("settings/features");

/** settings/features.ownDuplicateCheck (6.10 기능 준비 게이트). Missing document or field => off. */
export async function ownDupEnabled(tx?: Transaction): Promise<boolean> {
  const snap = tx ? await tx.get(featuresRef()) : await featuresRef().get();
  return snap.get("ownDuplicateCheck") === true;
}

export type Strength = "strong" | "weak";

/**
 * Same date and receipt amount are implied by the member key. Strong: both merchants present and equal after the
 * 6.8 normalization (shared/merchant.normalizeMerchant, stored as merchantNorm). Weak: either side is [상호 없음].
 * Both present but different: no own match (that is a 6.8 ③ near-info candidate, finance only).
 */
export function classifyOwn(cardMerchantKey: string | null, memberMerchantNorm: string | null | undefined): Strength | null {
  const m = !memberMerchantNorm || memberMerchantNorm === "NONE" ? null : memberMerchantNorm;
  if (cardMerchantKey === null || m === null) return "weak";
  return cardMerchantKey === m ? "strong" : null;
}

/** Strong match between two receipt entries (6.10, 8.2 check 5). */
export const strongEntryMatch = (
  a: Pick<ReceiptEntry, "receiptDate" | "receiptAmountCents" | "merchantKey">,
  b: Pick<ReceiptEntry, "receiptDate" | "receiptAmountCents" | "merchantKey">,
) =>
  a.receiptDate === b.receiptDate &&
  a.receiptAmountCents === b.receiptAmountCents &&
  !!a.merchantKey &&
  !!b.merchantKey &&
  a.merchantKey === b.merchantKey;

export type Progress = "in_progress" | "rejected" | "check_pending" | "paid";

/** 진행 중 / 반려 후 수정 대기 / 수표 발송 대기 / 지급 완료 (6.10 처리 흐름 4). */
export function progressOf(status: ClaimStatus): Progress {
  if (status === "rejected") return "rejected";
  if (status === "check_pending") return "check_pending";
  if (status === "check_sent" || status === "deposited") return "paid";
  return "in_progress";
}

/** Pacific date the claim was (first) submitted. */
export const submittedOn = (c: Pick<Claim, "submittedAt" | "firstSubmittedAt">) => {
  const t = c.firstSubmittedAt ?? c.submittedAt;
  return t && typeof t.toMillis === "function" ? pacificDate(new Date(t.toMillis())) : null;
};

export interface OwnCard {
  cardId: string;
  metaKey: string;
  /** Normalized merchant (shared/merchant.normalizeMerchant) or null for [상호 없음]. */
  merchantKey: string | null;
}

export interface OwnMatch {
  strength: Strength;
  memberId: string;
  claimId: string;
  receiptId: string;
  claim: Claim;
  entry: ReceiptEntry;
  /** The matched member (its `txn` evidence is used by the 1.17 drafting check). */
  member: MemberDoc;
}

export interface OwnCardResult {
  cardId: string;
  /** "unchecked": not queried (budget) or the query failed. */
  status: "checked" | "unchecked";
  /** Verified matches, newest registration first, at most OWN_DUP.matchesPerCard. */
  matches: OwnMatch[];
  /** Exact number of matches when the result is complete; null when partial or unchecked. */
  total: number | null;
  /** Members truncated (21st present) or the claim document cap was reached: "확인한 범위에서". */
  partial: boolean;
}

/** Abstracts plain reads (drafting check) and transaction reads (submit). */
export interface OwnReader {
  query(q: Query): Promise<QuerySnapshot>;
  getAll(refs: DocumentReference[]): Promise<DocumentSnapshot[]>;
}

export const txReader = (tx: Transaction): OwnReader => ({
  query: (q) => tx.get(q),
  getAll: (rs) => (rs.length ? tx.getAll(...rs) : Promise.resolve([])),
});
export const plainReader: OwnReader = {
  query: (q) => q.get(),
  getAll: (rs) => (rs.length ? db.getAll(...rs) : Promise.resolve([])),
};

/** Own members of one date_amount key: same email key, active, newest registration first (then member id). */
export const ownMembersQuery = (metaKey: string, emailKey: string, limit: number) =>
  refs
    .members(metaKey)
    .where("claimantEmailKey", "==", emailKey)
    .where("status", "==", "active")
    .orderBy("registeredAt", "desc")
    .limit(limit);

export interface FindOwnArgs {
  emailKey: string;
  cards: OwnCard[];
  /** Resubmit / revision draft: this claim's own members are left out (they are re-registered by this commit). */
  excludeClaimId?: string | null;
  /** Number of the excluded claim's current receipts per metaKey (widens that key's query so others still get 21). */
  excludeCounts?: Map<string, number>;
  /** "unchecked": a failed query marks its cards unchecked (drafting). "throw": rethrow (submit -> recovery). */
  onQueryError: "unchecked" | "throw";
}

export interface FindOwnOut {
  results: Map<string, OwnCardResult>;
  used: { members: number; claims: number };
}

/**
 * Runs the own-claim comparison under the 6.10 budget: per distinct key, before its query, the remaining work budget
 * must cover the whole query (21 + own-claim widening); otherwise that card and every later key are "unchecked".
 * Claim documents (for number/date/status and to verify the member) are read on demand, de-duplicated, at most 50,
 * each checked against the remaining budget before it is read.
 */
export async function findOwnMatches(reader: OwnReader, a: FindOwnArgs): Promise<FindOwnOut> {
  const results = new Map<string, OwnCardResult>();
  const claims = new Map<string, Claim | null>();
  let left: number = OWN_DUP.budget;
  let claimReads = 0;
  let members = 0;
  let stopped = false;

  const byKey = new Map<string, OwnCard[]>();
  for (const c of a.cards) byKey.set(c.metaKey, [...(byKey.get(c.metaKey) ?? []), c]);
  const unchecked = (c: OwnCard) => results.set(c.cardId, { cardId: c.cardId, status: "unchecked", matches: [], total: null, partial: true });

  for (const [metaKey, cards] of byKey) {
    const widen = a.excludeClaimId ? (a.excludeCounts?.get(metaKey) ?? 0) : 0;
    const limit = OWN_DUP.membersPerKey + widen;
    if (stopped || left < limit) {
      stopped = true;
      cards.forEach(unchecked);
      continue;
    }
    let snap: QuerySnapshot;
    try {
      snap = await reader.query(ownMembersQuery(metaKey, a.emailKey, limit));
    } catch (e) {
      if (a.onQueryError === "throw") throw e;
      cards.forEach(unchecked);
      continue;
    }
    left -= snap.size;
    members += snap.size;
    const others = snap.docs
      .map((d) => ({ id: d.id, m: d.data() as MemberDoc }))
      .filter((x) => x.m.claimId !== a.excludeClaimId && x.m.claimantEmailKey === a.emailKey && x.m.status === "active");
    const truncated = snap.size >= limit;
    const window = others.slice(0, OWN_DUP.membersPerKey - 1);

    for (const card of cards) {
      const candidates = window
        .map((x) => ({ ...x, strength: classifyOwn(card.merchantKey, x.m.merchantNorm) }))
        .filter((x): x is typeof x & { strength: Strength } => x.strength !== null);
      const verified: OwnMatch[] = [];
      let invalid = 0;
      let capped = false;
      for (let i = 0; i < candidates.length && verified.length < OWN_DUP.matchesPerCard; ) {
        // Read the claim documents still needed for the next matches in one batch, within both caps.
        const need = OWN_DUP.matchesPerCard - verified.length;
        const batch = candidates.slice(i, i + need);
        const toRead = [...new Set(batch.map((x) => x.m.claimId).filter((id) => !claims.has(id)))];
        const allowed = Math.max(0, Math.min(toRead.length, OWN_DUP.claimDocsMax - claimReads, left));
        if (allowed < toRead.length) capped = true;
        const ids = toRead.slice(0, allowed);
        const snaps = await reader.getAll(ids.map((id) => refs.claim(id)));
        ids.forEach((id, k) => claims.set(id, (snaps[k].data() as Claim | undefined) ?? null));
        claimReads += ids.length;
        left -= ids.length;
        let progressed = false;
        for (const x of batch) {
          if (!claims.has(x.m.claimId)) break; // not readable within the caps
          progressed = true;
          i++;
          const c = claims.get(x.m.claimId);
          const entry = c?.entries?.find((e) => e.receiptId === x.m.receiptId);
          // The member must still describe a live receipt of a non-cancelled claim of the same email key.
          if (!c || !entry || c.status === "cancelled" || c.claimantEmailKey !== a.emailKey) {
            invalid++;
            continue;
          }
          verified.push({ strength: x.strength, memberId: x.id, claimId: x.m.claimId, receiptId: x.m.receiptId, claim: c, entry, member: x.m });
          if (verified.length >= OWN_DUP.matchesPerCard) break;
        }
        if (!progressed) break;
      }
      const partial = truncated || capped;
      results.set(card.cardId, {
        cardId: card.cardId,
        status: "checked",
        matches: verified,
        total: partial ? null : candidates.length - invalid,
        partial,
      });
    }
  }
  return { results, used: { members, claims: claimReads } };
}
