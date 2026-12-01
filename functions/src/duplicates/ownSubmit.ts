// Own-claim comparison inside the submit / resubmit transaction (design.md 6.10 제출 때).
// The server does not trust the screen's result: in the READ phase it queries the claimant's own members per
// date_amount with the same budget as checkOwnDuplicates, classifies strong/weak with the same function, and the
// commit writes claims/{id}/duplicateRefs/{round} (server only) plus own_* entries for claim.duplicateWarnings.
//
// The 6.8 judgement (prepareReservations) is untouched: an own match is also a ② match and already needs an
// exception reason. If this part fails technically (missing index, outage), it throws OwnDupFailure so the caller's
// recovery (claimant/recovery.ts) commits again WITHOUT it and marks the round "unchecked".
import type { DocumentReference, Transaction } from "firebase-admin/firestore";
import type { Claim, ClaimFile, ReceiptEntry } from "../shared/types";
import { db, Timestamp } from "../lib/firebase";
import { metaKeyOf, refs } from "./keys";
import { findOwnMatches, OWN_DUP, ownDupEnabled, txReader, type OwnMatch, type Strength } from "./own";
import type { ReceiptForReservation } from "./reserve";

/** Marks a technical failure of the optional own-claim comparison (recovery commits without it). */
export class OwnDupFailure extends Error {
  constructor(public inner: unknown) {
    super("own_duplicate_check_failed");
    this.name = "OwnDupFailure";
  }
}

export interface DuplicateRef {
  strength: Strength;
  prevClaimId: string;
  /** Round of the previous claim when this ref was recorded. */
  prevRound: number;
  prevReceiptId: string;
  prevFileIds: string[];
  /** Storage generation of each prevFileIds entry (null = not read; comparison then refuses). */
  prevFileGenerations: (string | null)[];
  /** What the previous claim claimed with that receipt (partial claims: the remaining amount case). */
  prevClaimedCents: number;
}

export interface DuplicateRefsDoc {
  claimId: string;
  round: number;
  claimantEmailKey: string;
  status: "done" | "partial";
  receipts: Record<string, { refs: DuplicateRef[]; partial: boolean; unchecked: boolean }>;
  createdAt: Timestamp;
}

export type OwnWarning = {
  receiptId: string;
  kind: "own_strong" | "own_weak";
  reason: string;
  prevClaimNo: string;
  prevSubmittedAt: Timestamp;
};

export interface OwnDupPrep {
  status: "done" | "partial" | "off";
  warnings: OwnWarning[];
  refs: DuplicateRefsDoc | null;
  commit(tx: Transaction): void;
}

export const duplicateRefsRef = (claimId: string, round: number) => db.doc(`claims/${claimId}/duplicateRefs/${round}`);

/**
 * READ phase. `ownEntries` = the claim's current entries on resubmit (own members are excluded and the query widened
 * by their count per key). Never throws a business error; technical errors become OwnDupFailure.
 */
export async function prepareOwnDuplicates(
  tx: Transaction,
  a: { claimId: string; round: number; emailKey: string; receipts: ReceiptForReservation[]; ownEntries?: ReceiptEntry[] },
): Promise<OwnDupPrep> {
  try {
    if (!(await ownDupEnabled(tx))) return { status: "off", warnings: [], refs: null, commit: () => {} };
    const excludeCounts = new Map<string, number>();
    for (const e of a.ownEntries ?? []) {
      const k = metaKeyOf(e.receiptDate, e.receiptAmountCents);
      excludeCounts.set(k, (excludeCounts.get(k) ?? 0) + 1);
    }
    const reader = txReader(tx);
    const { results } = await findOwnMatches(reader, {
      emailKey: a.emailKey,
      cards: a.receipts.slice(0, OWN_DUP.cardsMax).map((r) => ({
        cardId: r.receiptId,
        metaKey: metaKeyOf(r.receiptDate, r.receiptAmountCents),
        merchantKey: r.merchantKey,
      })),
      excludeClaimId: a.ownEntries ? a.claimId : null,
      excludeCounts,
      onQueryError: "throw",
    });

    // Pin file generations of strong refs (8.2 check 4 compares file + generation). Bounded separately.
    const strong: OwnMatch[] = [...results.values()].flatMap((r) => r.matches.filter((m) => m.strength === "strong"));
    const fileRefs = new Map<string, DocumentReference>();
    for (const m of strong) {
      for (const f of m.entry.fileIds ?? []) {
        const path = `claims/${m.claimId}/files/${f}`;
        if (!fileRefs.has(path) && fileRefs.size < OWN_DUP.fileReadsMax) fileRefs.set(path, db.doc(path));
      }
    }
    const fileList = [...fileRefs.entries()];
    const fileSnaps = fileList.length ? await tx.getAll(...fileList.map(([, r]) => r)) : [];
    const generations = new Map<string, string | null>();
    fileList.forEach(([path], i) => {
      const f = fileSnaps[i].data() as ClaimFile | undefined;
      generations.set(path, f?.generation != null ? String(f.generation) : null);
    });

    const receipts: DuplicateRefsDoc["receipts"] = {};
    const warnings: OwnWarning[] = [];
    let partial = false;
    for (const r of a.receipts) {
      const res = results.get(r.receiptId);
      const unchecked = !res || res.status === "unchecked";
      const refsOf: DuplicateRef[] = (res?.matches ?? []).slice(0, OWN_DUP.matchesPerCard).map((m) => ({
        strength: m.strength,
        prevClaimId: m.claimId,
        prevRound: m.claim.round,
        prevReceiptId: m.receiptId,
        prevFileIds: [...(m.entry.fileIds ?? [])],
        prevFileGenerations: (m.entry.fileIds ?? []).map((f) =>
          m.strength === "strong" ? (generations.get(`claims/${m.claimId}/files/${f}`) ?? null) : null,
        ),
        prevClaimedCents: m.entry.claimedCents,
      }));
      const rPartial = unchecked || !!res?.partial;
      if (rPartial) partial = true;
      if (refsOf.length || rPartial) receipts[r.receiptId] = { refs: refsOf, partial: rPartial, unchecked };
      if (refsOf.length) {
        const first = (res!.matches.find((m) => m.strength === "strong") ?? res!.matches[0]) as OwnMatch;
        warnings.push({
          receiptId: r.receiptId,
          kind: first.strength === "strong" ? "own_strong" : "own_weak",
          reason: (r.exceptionReason ?? "").trim(),
          prevClaimNo: first.claim.claimNo,
          prevSubmittedAt: (first.claim.firstSubmittedAt ?? first.claim.submittedAt) as Timestamp,
        });
      }
    }
    if (a.receipts.length > OWN_DUP.cardsMax) partial = true;

    const doc: DuplicateRefsDoc = {
      claimId: a.claimId,
      round: a.round,
      claimantEmailKey: a.emailKey,
      status: partial ? "partial" : "done",
      receipts,
      createdAt: Timestamp.now(),
    };
    return {
      status: doc.status,
      warnings,
      refs: doc,
      commit: (wtx) => wtx.set(duplicateRefsRef(a.claimId, a.round), doc),
    };
  } catch (e) {
    // Contention (ABORTED) is the transaction's own business: let the SDK retry the whole commit as usual.
    if ((e as { code?: unknown } | null)?.code === 10) throw e;
    throw new OwnDupFailure(e);
  }
}

/** Claim fields of the round's own comparison status (6.10: "본인 비교 미확인" on the recovery re-commit). */
export const ownDupCheckField = (round: number, status: "done" | "partial" | "off" | "unchecked"): NonNullable<Claim["ownDupCheck"]> => ({
  round,
  status,
});
