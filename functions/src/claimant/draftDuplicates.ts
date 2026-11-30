// checkDraftDuplicates (design.md 6.8 확인하는 때 1): compares cards of the SAME draft only. Never looks at other
// claims, so typing dates/amounts cannot probe the church-wide reservations (Q33).
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { hitLimits } from "../lib/rateLimit";
import { parseDollarsToCents } from "../shared/money";
import { normalizeMerchant } from "../shared/merchant";
import { LIMITS } from "../shared/constants";
import { draftIdSchema, loadDraft } from "./drafts";

export interface DraftCard {
  receiptId: string;
  receiptDate: string;
  merchantKey: string | null; // null = [상호 없음]
  receiptAmountCents: number | null;
  fileHashes: string[];
}

export interface DraftConflict {
  receiptId: string;
  kind: "same_file_in_claim" | "same_info_in_claim";
  withReceiptIds: string[];
}

/** Pure comparison shared by tests: same file hash, or same date+amount with equal merchant or either [상호 없음]. */
export function compareDraftCards(cards: DraftCard[]): DraftConflict[] {
  const out: DraftConflict[] = [];
  for (const a of cards) {
    const sameFile = new Set<string>();
    const sameInfo = new Set<string>();
    for (const b of cards) {
      if (a === b) continue;
      if (a.fileHashes.some((h) => b.fileHashes.includes(h))) sameFile.add(b.receiptId);
      if (
        a.receiptDate &&
        a.receiptAmountCents !== null &&
        a.receiptDate === b.receiptDate &&
        a.receiptAmountCents === b.receiptAmountCents &&
        (a.merchantKey === null || b.merchantKey === null || a.merchantKey === b.merchantKey)
      ) {
        sameInfo.add(b.receiptId);
      }
    }
    if (sameFile.size) out.push({ receiptId: a.receiptId, kind: "same_file_in_claim", withReceiptIds: [...sameFile] });
    if (sameInfo.size) out.push({ receiptId: a.receiptId, kind: "same_info_in_claim", withReceiptIds: [...sameInfo] });
  }
  return out;
}

const schema = z.object({
  draftId: draftIdSchema,
  receipts: z
    .array(
      z.object({
        receiptId: z.string().max(40),
        receiptDate: z.string().max(10),
        merchant: z.string().max(400).nullable().optional(),
        noMerchant: z.boolean().optional(),
        receiptAmount: z.string().max(20),
        fileHashes: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(LIMITS.filesPerReceipt),
      }),
    )
    .max(LIMITS.receiptsPerClaim),
});

export const checkDraftDuplicatesDef = defineCallable({ schema }, async ({ draftId, receipts }, req) => {
  const { uid } = await loadDraft(req, draftId);
  // 사전 확인 요청 제한 (14장). Generous enough for live checks while typing (the screen debounces).
  await hitLimits([{ key: `draftDup:uid:${uid}`, max: 300, windowSeconds: 3600 }]);
  const cards: DraftCard[] = receipts.map((r) => ({
    receiptId: r.receiptId,
    receiptDate: r.receiptDate,
    merchantKey: r.noMerchant ? null : normalizeMerchant(r.merchant ?? "") ?? `__empty_${r.receiptId}`,
    receiptAmountCents: parseDollarsToCents(r.receiptAmount),
    fileHashes: r.fileHashes,
  }));
  return { conflicts: compareDraftCards(cards) };
});
