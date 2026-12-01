// checkOwnDuplicates (design.md 6.10 처리 흐름, 8.1 본인 청구 중복 확인, 11장).
// Compares the cards being written with the claimant's OWN earlier claims (same server-stored email key) only.
// App Check is always enforced (independent of the deploy-time monitor mode). Firestore reads only: no Storage,
// image processing or AI calls. Results never include other people's claims or the previous merchant.
import { z } from "zod";
import type { Claim } from "../shared/types";
import { parseDollarsToCents } from "../shared/money";
import { normalizeMerchant } from "../shared/merchant";
import { isValidDateString } from "../shared/time";
import { LIMITS } from "../shared/constants";
import { defineCallable } from "../lib/callable";
import { hitLimits } from "../lib/rateLimit";
import { precondition } from "../lib/errors";
import { draftIdSchema, loadDraft, requireVerified } from "../claimant/drafts";
import { metaKeyOf, refs } from "./keys";
import { findOwnMatches, OWN_DUP, ownDupEnabled, plainReader, progressOf, submittedOn, type OwnCard, type Progress, type Strength } from "./own";

const cardSchema = z.object({
  cardId: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  receiptDate: z.string().max(10),
  receiptAmount: z.string().max(20),
  merchant: z.string().max(LIMITS.merchantMaxLen * 4).nullable().optional(),
  noMerchant: z.boolean().optional(),
});

// Unknown keys (e.g. an email the screen might send) are stripped by zod and never used (6.10 비교 범위).
const schema = z.object({ draftId: draftIdSchema, cards: z.array(cardSchema).min(1).max(OWN_DUP.cardsMax) });

export interface OwnCheckMatch {
  strength: Strength;
  claimNo: string;
  /** Pacific date (YYYY-MM-DD) of the previous claim's submission. */
  submittedOn: string | null;
  progress: Progress;
}

export interface OwnCheckResult {
  cardId: string;
  /** invalid: date/amount/merchant not usable yet (not compared). */
  status: "checked" | "unchecked" | "invalid";
  matches: OwnCheckMatch[];
  /** "외 N건": matches beyond those shown, only when the check was complete. */
  more: number | null;
  partial: boolean;
}

export const OWN_CHECK_OPTIONS = { enforceAppCheck: true, secrets: [] as never[] };

export const checkOwnDuplicatesDef = defineCallable(
  { schema, options: OWN_CHECK_OPTIONS },
  async ({ draftId, cards }, req): Promise<{ enabled: boolean; results: OwnCheckResult[] }> => {
    const { uid, draft } = await loadDraft(req, draftId);
    // 초안 주인·open·만료 전·cleaning 아님 (loadDraft) and the e-mail must be verified.
    if (draft.status !== "open") precondition("draft_not_open");
    const { emailKey } = requireVerified(draft);
    if (!(await ownDupEnabled())) return { enabled: false, results: [] };
    await hitLimits([
      { key: `ownDup:uid:${uid}`, max: 60, windowSeconds: 600 },
      { key: `ownDup:draft:${draftId}`, max: 300, windowSeconds: 86400 },
    ]);

    const invalid: OwnCheckResult[] = [];
    const valid: OwnCard[] = [];
    const seen = new Set<string>();
    for (const c of cards) {
      if (seen.has(c.cardId)) continue;
      seen.add(c.cardId);
      const cents = parseDollarsToCents(c.receiptAmount);
      const merchantKey = c.noMerchant ? null : normalizeMerchant(c.merchant ?? "");
      if (!isValidDateString(c.receiptDate) || cents === null || cents < 1 || (!c.noMerchant && !merchantKey)) {
        invalid.push({ cardId: c.cardId, status: "invalid", matches: [], more: null, partial: false });
        continue;
      }
      valid.push({ cardId: c.cardId, metaKey: metaKeyOf(c.receiptDate, cents), merchantKey });
    }

    // Revision draft: the claim being revised is not "another" claim; its members are left out.
    let excludeCounts: Map<string, number> | undefined;
    if (draft.kind === "revision") {
      const own = (await refs.claim(draft.claimId).get()).data() as Claim | undefined;
      excludeCounts = new Map();
      for (const e of own?.entries ?? []) {
        const k = metaKeyOf(e.receiptDate, e.receiptAmountCents);
        excludeCounts.set(k, (excludeCounts.get(k) ?? 0) + 1);
      }
    }

    const { results } = await findOwnMatches(plainReader, {
      emailKey,
      cards: valid,
      excludeClaimId: draft.kind === "revision" ? draft.claimId : null,
      excludeCounts,
      onQueryError: "unchecked",
    });

    const out: OwnCheckResult[] = valid.map((c) => {
      const r = results.get(c.cardId)!;
      return {
        cardId: c.cardId,
        status: r.status,
        matches: r.matches.map((m) => ({
          strength: m.strength,
          claimNo: m.claim.claimNo,
          submittedOn: submittedOn(m.claim),
          progress: progressOf(m.claim.status),
        })),
        more: r.total === null ? null : Math.max(0, r.total - r.matches.length),
        partial: r.status === "checked" && r.partial,
      };
    });
    return { enabled: true, results: [...out, ...invalid] };
  },
);
