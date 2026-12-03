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
import { findOwnMatches, OWN_DUP, ownDupEnabled, plainReader, progressOf, submittedOn, type OwnCard, type OwnCardResult, type Progress, type Strength } from "./own";
import { effectiveTxnMode, readTxnSettings, runTxnEvidence, txnModeAllows, type TxnMode, type TxnSettings } from "../lib/txnMatch";
import { RUN_REF_RE } from "../ocr/constants";
import { runRef as ocrRunRef, type OcrRunDoc } from "../ocr/model";
import { judgePair, usableTxn, type MemberTxn } from "./txnJudge";

const cardSchema = z.object({
  cardId: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  receiptDate: z.string().max(10),
  receiptAmount: z.string().max(20),
  merchant: z.string().max(LIMITS.merchantMaxLen * 4).nullable().optional(),
  noMerchant: z.boolean().optional(),
  /**
   * 1.17 ② 보조 판정 (6.10 같은 규칙): the card's last auto-read run key and ALL its file refs. Evidence is used only
   * when every file is an upload slot and the run read exactly those slots; anything else = 모름 (notice unchanged).
   */
  runRef: z.string().max(100).nullable().optional(),
  files: z
    .array(z.union([z.object({ slotId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }), z.object({ fileId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) })]))
    .max(LIMITS.filesPerReceipt)
    .optional(),
});

// Unknown keys (e.g. an email the screen might send) are stripped by zod and never used (6.10 비교 범위).
const schema = z.object({
  draftId: draftIdSchema,
  cards: z.array(cardSchema).min(1).max(OWN_DUP.cardsMax),
  /** Department chosen on the form (pilot scope of 1.17 only; missing = outside a department-limited pilot). */
  departmentCode: z.string().max(20).nullable().optional(),
});

export interface OwnCheckMatch {
  strength: Strength;
  claimNo: string;
  /** Pacific date (YYYY-MM-DD) of the previous claim's submission. */
  submittedOn: string | null;
  progress: Progress;
  /** 1.17 "매우 높음": "이전에 청구한 {claimNo}의 영수증과 같은 영수증으로 보입니다". */
  sameReceipt?: true;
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

type CardInput = z.infer<typeof cardSchema>;

/** The card's evidence from its run (drafting check: uploads are create-only, so slot ids + paths pin the photos). */
async function draftEvidence(draftId: string, c: CardInput): Promise<MemberTxn | null> {
  if (typeof c.runRef !== "string" || !RUN_REF_RE.test(c.runRef) || !c.files?.length) return null;
  const slotIds = c.files.flatMap((f) => ("slotId" in f ? [f.slotId] : []));
  if (slotIds.length !== c.files.length || new Set(slotIds).size !== slotIds.length) return null;
  const run = (await ocrRunRef(draftId, c.runRef).get()).data() as OcrRunDoc | undefined;
  if (!run || run.slots.length !== slotIds.length || !run.slots.every((p) => slotIds.includes(p.slotId))) return null;
  const r = runTxnEvidence(run, run.slots.map((p) => ({ slotId: p.slotId, path: p.path, generation: String(p.generation) })));
  return r.known ? usableTxn(r.evidence) : null;
}

/**
 * 6.10 with the 1.17 rule: "낮음" is certain (mode on, card evidence, every match strong + low on an allowed type,
 * the whole own result listed) -> the notice is left out; a "매우 높음" match (mode allows display) is flagged so the
 * screen says "같은 영수증으로 보입니다". Anything else: unchanged.
 */
export function applyTxnToOwn(
  r: OwnCardResult,
  ev: MemberTxn | null,
  merchantKey: string | null,
  t: { mode: TxnMode; settings: TxnSettings },
): { suppress: boolean; sameReceipt: boolean[] } {
  const none = { suppress: false, sameReceipt: r.matches.map(() => false) };
  if (!txnModeAllows(t.mode, "judge") || !ev || r.status !== "checked" || !r.matches.length) return none;
  const pairs = r.matches.map((m) =>
    judgePair(ev, usableTxn(m.member.txn), { sameMerchant: m.strength === "strong", allowedTypes: t.settings.types }),
  );
  const display = txnModeAllows(t.mode, "display");
  const complete = !r.partial && r.total === r.matches.length;
  const suppress =
    txnModeAllows(t.mode, "autoPass") &&
    complete &&
    merchantKey !== null &&
    r.matches.every((m) => m.strength === "strong") &&
    pairs.every((p) => p.result === "low" && p.lowAllowed);
  return { suppress, sameReceipt: pairs.map((p) => display && p.result === "high") };
}

export const OWN_CHECK_OPTIONS = { enforceAppCheck: true, secrets: [] as never[] };

export const checkOwnDuplicatesDef = defineCallable(
  { schema, options: OWN_CHECK_OPTIONS },
  async ({ draftId, cards, departmentCode }, req): Promise<{ enabled: boolean; results: OwnCheckResult[] }> => {
    const { uid, draft } = await loadDraft(req, draftId, ["new", "revision"]);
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

    // 1.17: mode re-read now (pilot scope with the form's department); evidence only when the mode allows judging.
    const settings = await readTxnSettings();
    const mode = effectiveTxnMode(settings, Date.now(), departmentCode ?? null);
    const inputs = new Map(cards.map((c) => [c.cardId, c]));
    const evidence = new Map<string, MemberTxn | null>();
    if (txnModeAllows(mode, "judge")) {
      for (const c of valid) {
        if (!results.get(c.cardId)?.matches.length) continue;
        evidence.set(c.cardId, await draftEvidence(draftId, inputs.get(c.cardId)!).catch(() => null));
      }
    }

    const out: OwnCheckResult[] = valid.map((c) => {
      const r = results.get(c.cardId)!;
      const t = applyTxnToOwn(r, evidence.get(c.cardId) ?? null, c.merchantKey, { mode, settings });
      if (t.suppress) return { cardId: c.cardId, status: "checked", matches: [], more: 0, partial: false };
      return {
        cardId: c.cardId,
        status: r.status,
        matches: r.matches.map((m, i) => ({
          strength: m.strength,
          claimNo: m.claim.claimNo,
          submittedOn: submittedOn(m.claim),
          progress: progressOf(m.claim.status),
          ...(t.sameReceipt[i] ? { sameReceipt: true as const } : {}),
        })),
        more: r.total === null ? null : Math.max(0, r.total - r.matches.length),
        partial: r.status === "checked" && r.partial,
      };
    });
    return { enabled: true, results: [...out, ...invalid] };
  },
);
