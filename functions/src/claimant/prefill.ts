// 지난 청구 정보로 채우기 (design 8.1, 10.3 getClaimantPrefill, 1.16 Q52/Q53).
// Answers only for the caller's own open "new" draft whose email was verified (code, or a remembered device that is
// still valid right now) within the last 30 minutes. The only lookup key is the server-verified email key: no email,
// claim id or path is accepted from the request, and no claim is read before those checks pass.
// Reads: at most one claim (latest submittedAt within 1 year) + its private/contact + the committee/department docs.
// The answer holds only the allowed fields, in the claim form's shape (form.ts claimFormSchema) so the screen can
// drop them in: classification (only if usable now), claimant info, payee info. Never receipts, amounts, numbers,
// status or whole documents.
import { z } from "zod";
import { logger } from "firebase-functions/v2";
import { FieldPath } from "firebase-admin/firestore";
import type { Claim, ClaimContact, Committee, Delivery, Department, MailingAddress } from "../shared/types";
import { db, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { clientIp, requireAnonymous } from "../lib/session";
import { precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { DRAFT_KINDS, draftIdSchema, draftRef, checkDraft, recheckDeviceVerification, requireVerified } from "./drafts";
import { orgUsable } from "../claims/common";
import { isDevProject } from "../lib/env";

/** Verification must be younger than this (10.3: 확인 후 30분 이내). */
export const PREFILL_VERIFY_WINDOW_MS = 30 * 60_000;
/** Only claims submitted within this window are used (8.1: 1년보다 오래된 청구만 있으면 채우지 않는다). */
export const PREFILL_LOOKBACK_MS = 365 * 86400_000;

export interface PrefillAddress {
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  zip: string;
}

export interface ClaimantPrefill {
  /** The originally requested committee, only when usable now (else null). */
  committeeCode: string | null;
  /** The originally requested department, only when it and its committee are usable now (else null). */
  departmentCode: string | null;
  claimant: { nameKo: string; nameEn: string; phone: string; delivery: Delivery; address: PrefillAddress | null };
  /** true when the last claim had a different payee (the screen opens that section). */
  payeeDiffers: boolean;
  /** Same shape as the form's `payee`: null when the claimant was the payee. */
  payee: { nameEn: string; address: PrefillAddress | null } | null;
}

const addr = (a: MailingAddress | null | undefined): PrefillAddress | null =>
  a ? { line1: a.line1 ?? "", line2: a.line2 ?? null, city: a.city ?? "", state: a.state ?? "", zip: a.zip ?? "" } : null;

export const getClaimantPrefillDef = defineCallable(
  { schema: z.object({ draftId: draftIdSchema }) },
  async ({ draftId }, req): Promise<{ prefill: ClaimantPrefill | null }> => {
    const started = performance.now();
    const { uid } = requireAnonymous(req);
    const draft = checkDraft(await draftRef(draftId).get(), uid, DRAFT_KINDS.prefill);
    if (draft.status !== "open") precondition("draft_submitted");
    const { emailKey } = requireVerified(draft);
    const age = Date.now() - draft.emailVerifiedAt!.toMillis();
    if (age < 0 || age >= PREFILL_VERIFY_WINDOW_MS) precondition("verification_expired");
    // 10.3: email key / IP / anonymous session, 20 per hour each, counted apart from code sending and the list.
    await Promise.all([
      hitLimits([
        { key: `prefill:email:${emailKey}`, max: 20, windowSeconds: 3600 },
        { key: `prefill:ip:${clientIp(req)}`, max: 20, windowSeconds: 3600 },
        { key: `prefill:uid:${uid}`, max: 20, windowSeconds: 3600 },
      ], "prefill_rate_limited"),
      // Both checks must pass before reading the claim or its contact document (28차 F2).
      recheckDeviceVerification(draft),
    ]);

    const authorized = performance.now();
    const since = Timestamp.fromMillis(Date.now() - PREFILL_LOOKBACK_MS);
    const snap = await db
      .collection("claims")
      .where("claimantEmailKey", "==", emailKey)
      .where("submittedAt", ">=", since)
      .orderBy("submittedAt", "desc")
      .orderBy(FieldPath.documentId(), "desc")
      .limit(1)
      .select("committeeCode", "departmentCode", "claimant.nameKo", "claimant.nameEn", "claimant.delivery", "payee.nameEn")
      .get();
    const found = performance.now();
    const timing = () => isDevProject() ? {
      authorizationMs: Math.round(authorized - started), lookupMs: Math.round(found - authorized),
      totalMs: Math.round(performance.now() - started),
    } : {};
    if (snap.empty) {
      logger.info("getClaimantPrefill", { result: "none", ...timing() });
      return { prefill: null };
    }
    const claimSnap = snap.docs[0];
    const claim = claimSnap.data() as Pick<Claim, "committeeCode" | "departmentCode" | "claimant" | "payee">;
    const [contactSnap, deptSnap, committeeSnap] = await db.getAll(
      db.doc(`claims/${claimSnap.id}/private/contact`),
      db.doc(`departments/${claim.departmentCode}`),
      db.doc(`committees/${claim.committeeCode}`),
    );
    const contact = contactSnap.data() as ClaimContact | undefined;
    const dept = deptSnap.data() as Department | undefined;
    const committee = committeeSnap.data() as Committee | undefined;
    // 8.1 분류: the originally requested classification; a closed one is left empty, committee alone if only it is open.
    const committeeOk = orgUsable(committee);
    const deptOk = committeeOk && orgUsable(dept) && dept!.committeeCode === claim.committeeCode;

    const payee = claim.payee ? { nameEn: claim.payee.nameEn, address: addr(contact?.payeeAddress) } : null;
    const prefill: ClaimantPrefill = {
      committeeCode: committeeOk ? claim.committeeCode : null,
      departmentCode: deptOk ? claim.departmentCode : null,
      claimant: {
        nameKo: claim.claimant.nameKo,
        nameEn: claim.claimant.nameEn,
        phone: contact?.claimantPhone ?? "",
        delivery: claim.claimant.delivery,
        address: addr(contact?.claimantAddress),
      },
      payeeDiffers: !!payee,
      payee,
    };
    logger.info("getClaimantPrefill", { result: "found", ...timing() });
    return { prefill };
  },
);
