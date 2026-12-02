// checkDraftDuplicates (design.md 6.8 확인하는 때 1): compares cards of the SAME draft only. Never looks at other
// claims, so typing dates/amounts cannot probe the church-wide reservations (Q33).
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { hitLimits } from "../lib/rateLimit";
import { parseDollarsToCents } from "../shared/money";
import { normalizeMerchant } from "../shared/merchant";
import { LIMITS } from "../shared/constants";
import { findInClaimConflicts, sameInfo } from "../duplicates/inClaim";
import { DRAFT_KINDS, draftIdSchema, loadDraft } from "./drafts";

export interface DraftCard {
  receiptId: string;
  receiptDate: string;
  merchantKey: string | null; // null = [상호 없음]
  receiptAmountCents: number | null;
  fileHashes: string[];
  exceptionReason?: string | null;
}

export interface DraftConflict {
  receiptId: string;
  kind: "same_file_in_claim" | "same_info_in_claim";
  withReceiptIds: string[];
}

/**
 * Decides with findInClaimConflicts (the same rule the submit transaction uses, duplicates/inClaim.ts), so the draft
 * screen and submit give the same answer. withReceiptIds only says which other cards match, for display.
 * Cards without a usable date or amount yet are left out of the info comparison.
 */
export function compareDraftCards(cards: DraftCard[]): DraftConflict[] {
  const rs = cards.map((c) => ({
    receiptId: c.receiptId,
    receiptDate: c.receiptDate,
    receiptAmountCents: c.receiptAmountCents ?? Number.NaN,
    merchantKey: c.merchantKey,
    exceptionReason: c.exceptionReason ?? null,
    files: c.fileHashes.map((h) => ({ originalSha256: h })),
  }));
  const comparable = (r: (typeof rs)[number]) => !!r.receiptDate && Number.isFinite(r.receiptAmountCents);
  const fileConflicts = findInClaimConflicts(rs).filter((c) => c.kind === "same_file_in_claim");
  const infoConflicts = findInClaimConflicts(rs.filter(comparable)).filter((c) => c.kind === "same_info_in_claim");
  const byId = new Map(rs.map((r) => [r.receiptId, r]));
  const out: DraftConflict[] = [];
  for (const c of [...fileConflicts, ...infoConflicts]) {
    const a = byId.get(c.receiptId)!;
    const hashes = new Set(a.files.map((f) => f.originalSha256));
    const withIds = rs
      .filter((b) => b !== a)
      .filter((b) =>
        c.kind === "same_file_in_claim"
          ? b.files.some((f) => hashes.has(f.originalSha256))
          : comparable(b) && sameInfo(a, b),
      )
      .map((b) => b.receiptId);
    out.push({ receiptId: c.receiptId, kind: c.kind as DraftConflict["kind"], withReceiptIds: withIds });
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
        exceptionReason: z.string().max(LIMITS.reasonMaxLen).nullable().optional(),
      }),
    )
    .max(LIMITS.receiptsPerClaim),
});

export const checkDraftDuplicatesDef = defineCallable({ schema }, async ({ draftId, receipts }, req) => {
  const { uid } = await loadDraft(req, draftId, DRAFT_KINDS.duplicates);
  // 사전 확인 요청 제한 (14장). Generous enough for live checks while typing (the screen debounces).
  await hitLimits([{ key: `draftDup:uid:${uid}`, max: 300, windowSeconds: 3600 }]);
  const cards: DraftCard[] = receipts.map((r) => ({
    receiptId: r.receiptId,
    receiptDate: r.receiptDate,
    merchantKey: r.noMerchant ? null : normalizeMerchant(r.merchant ?? "") ?? `__empty_${r.receiptId}`,
    receiptAmountCents: parseDollarsToCents(r.receiptAmount),
    fileHashes: r.fileHashes,
    exceptionReason: r.exceptionReason ?? null,
  }));
  return { conflicts: compareDraftCards(cards) };
});
