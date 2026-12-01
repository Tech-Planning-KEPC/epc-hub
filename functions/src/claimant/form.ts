// Claim form input and server-side validation (design.md 5.6 영수증별 내역 규칙, 8.1).
// Amounts arrive as strings and are converted exactly to integer cents on the server.
import { z } from "zod";
import { LIMITS } from "../shared/constants";
import type { Delivery, MailingAddress } from "../shared/types";
import { parseDollarsToCents } from "../shared/money";
import { isValidDateString, pacificDate } from "../shared/time";
import { normalizeMerchant } from "../shared/merchant";
import { invalid } from "../lib/errors";

const str = (max: number) => z.string().max(max * 4); // generous raw cap; exact limits checked after trim

const addressSchema = z.object({
  line1: str(100),
  line2: str(100).optional().nullable(),
  city: str(60),
  state: str(30),
  zip: str(20),
});

export const fileRefSchema = z.union([
  // colorKeep: the removed [컬러로 보관] option (6.11, 1.14 Q46). Still accepted so older screens keep working, but
  // ignored: every photo is archived greyscale, and normalizeForm drops it.
  z.object({ slotId: z.string().regex(/^s_[A-Za-z0-9_-]{8,30}$/), colorKeep: z.boolean().optional() }),
  z.object({ fileId: z.string().regex(/^f_[A-Za-z0-9_-]{8,60}$/) }),
]);
export type FileRef = z.infer<typeof fileRefSchema>;

export const receiptInputSchema = z.object({
  receiptId: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  receiptDate: z.string().max(10),
  merchant: str(LIMITS.merchantMaxLen).nullable().optional(),
  noMerchant: z.boolean().optional(),
  receiptAmount: z.string().max(20),
  files: z.array(fileRefSchema).max(LIMITS.filesPerReceipt * 2),
  allocations: z
    .array(z.object({ itemCode: z.string().max(20), description: str(LIMITS.descriptionMaxLen), amount: z.string().max(20) }))
    .max(LIMITS.allocationsPerReceipt * 2),
  partialReason: str(LIMITS.reasonMaxLen).nullable().optional(),
  exceptionReason: str(LIMITS.reasonMaxLen).nullable().optional(),
  /**
   * 6.10 [계속 청구]: the claimant's answer to the own-claim notice. Only the reason is used, as the 6.8 exception
   * reason (when exceptionReason is empty); the kind is the screen's view and is never trusted.
   */
  duplicateAck: z
    .object({ kind: z.enum(["own_strong", "own_weak"]), reason: str(LIMITS.reasonMaxLen) })
    .nullable()
    .optional(),
  /**
   * 6.9.7: the card's last auto-read run key (runRef). Statistics only: it is NOT copied into NormalizedForm, so it
   * never enters the submission key or the decision signatures. A malformed value never fails the form; that
   * receipt is just counted as "no result" (ocr/stats.ts parseRunRef checks RUN_REF_RE).
   */
  runRef: z.string().max(100).nullable().optional(),
});

export const claimFormSchema = z.object({
  committeeCode: z.string().max(10),
  departmentCode: z.string().max(10),
  receipts: z.array(receiptInputSchema).max(LIMITS.receiptsPerClaim * 2),
  claimant: z.object({
    nameKo: str(40),
    nameEn: str(60),
    phone: str(30),
    delivery: z.enum(["pickup", "mail"]),
    address: addressSchema.nullable().optional(),
  }),
  payee: z.object({ nameEn: str(60), address: addressSchema.nullable().optional() }).nullable().optional(),
});
export type ClaimFormInput = z.infer<typeof claimFormSchema>;

export interface NormalizedAllocation {
  itemCode: string;
  description: string;
  amountCents: number;
}

export interface NormalizedReceipt {
  receiptId: string;
  receiptDate: string;
  merchant: string | null;
  noMerchant: boolean;
  merchantKey: string | null;
  receiptAmountCents: number;
  files: FileRef[];
  allocations: NormalizedAllocation[];
  claimedCents: number;
  partialReason: string | null;
  exceptionReason: string | null;
}

export interface NormalizedForm {
  committeeCode: string;
  departmentCode: string;
  receipts: NormalizedReceipt[];
  totalCents: number;
  claimant: { nameKo: string; nameEn: string; phone: string; delivery: Delivery; address: MailingAddress | null };
  payee: { nameEn: string; address: MailingAddress | null } | null;
  effectivePayee: { nameEn: string; delivery: Delivery };
  effectiveAddress: MailingAddress | null;
}

export interface FormError {
  receiptId?: string;
  field: string;
  reason: string;
}

const EN_NAME = /^[A-Za-z][A-Za-z .,'-]*$/;
const PHONE = /^[0-9+()\-. ]{7,25}$/;
const ZIP = /^\d{5}(-\d{4})?$/;

const clean = (s: string | null | undefined) => (s ?? "").normalize("NFC").trim().replace(/\s+/g, " ");
const fileRefKey = (f: FileRef) => ("slotId" in f ? `s:${f.slotId}` : `f:${f.fileId}`);

function normAddress(a: z.infer<typeof addressSchema> | null | undefined, field: string, errs: FormError[]): MailingAddress | null {
  if (!a) return null;
  const out: MailingAddress = {
    line1: clean(a.line1),
    line2: clean(a.line2) || undefined,
    city: clean(a.city),
    state: clean(a.state).toUpperCase(),
    zip: clean(a.zip),
  };
  if (!out.line1 || out.line1.length > 100) errs.push({ field: `${field}.line1`, reason: "address_invalid" });
  if ((out.line2 ?? "").length > 100) errs.push({ field: `${field}.line2`, reason: "address_invalid" });
  if (!out.city || out.city.length > 60) errs.push({ field: `${field}.city`, reason: "address_invalid" });
  if (!/^[A-Z]{2}$/.test(out.state)) errs.push({ field: `${field}.state`, reason: "address_invalid" });
  if (!ZIP.test(out.zip)) errs.push({ field: `${field}.zip`, reason: "address_invalid" });
  return out;
}

/**
 * Validate and normalize the form. Throws invalid("form_invalid", { errors }) listing every problem
 * (receiptId + field) so the screen can mark the right card. `today` is the Pacific date.
 */
export function validateForm(input: ClaimFormInput, today = pacificDate(new Date())): NormalizedForm {
  const errs: FormError[] = [];
  const receipts: NormalizedReceipt[] = [];

  if (input.receipts.length < 1 || input.receipts.length > LIMITS.receiptsPerClaim) {
    errs.push({ field: "receipts", reason: "receipt_count" });
  }
  const seenIds = new Set<string>();
  const seenFiles = new Set<string>();
  let allocationLines = 0;

  for (const r of input.receipts) {
    const rid = r.receiptId;
    const e = (field: string, reason: string) => errs.push({ receiptId: rid, field, reason });
    if (seenIds.has(rid)) e("receiptId", "receipt_id_duplicate");
    seenIds.add(rid);

    if (!isValidDateString(r.receiptDate)) e("receiptDate", "date_invalid");
    else if (r.receiptDate > today) e("receiptDate", "date_in_future");

    const noMerchant = !!r.noMerchant;
    let merchant: string | null = null;
    let merchantKey: string | null = null;
    if (!noMerchant) {
      merchant = clean(r.merchant);
      if (!merchant) e("merchant", "merchant_required");
      else if (merchant.length > LIMITS.merchantMaxLen) e("merchant", "merchant_too_long");
      else {
        merchantKey = normalizeMerchant(merchant);
        if (!merchantKey) e("merchant", "merchant_required");
      }
    }

    const receiptAmountCents = parseDollarsToCents(r.receiptAmount);
    if (receiptAmountCents === null || receiptAmountCents < LIMITS.minAllocationCents) e("receiptAmount", "amount_invalid");
    else if (receiptAmountCents > LIMITS.maxReceiptCents) e("receiptAmount", "amount_too_large");

    if (r.files.length < 1 || r.files.length > LIMITS.filesPerReceipt) e("files", "file_count");
    const keys = r.files.map(fileRefKey);
    if (new Set(keys).size !== keys.length) e("files", "file_repeated");
    // The same uploaded file may not appear on two cards either (6.8: 같은 청구 안에서도 같은 파일 불가).
    if (keys.some((k) => seenFiles.has(k))) e("files", "file_repeated");
    keys.forEach((k) => seenFiles.add(k));

    if (r.allocations.length < 1 || r.allocations.length > LIMITS.allocationsPerReceipt) e("allocations", "allocation_count");
    allocationLines += r.allocations.length;
    const allocations: NormalizedAllocation[] = r.allocations.map((a, i) => {
      const amountCents = parseDollarsToCents(a.amount);
      const description = clean(a.description);
      if (!a.itemCode) e(`allocations.${i}.itemCode`, "item_required");
      if (!description) e(`allocations.${i}.description`, "description_required");
      else if (description.length > LIMITS.descriptionMaxLen) e(`allocations.${i}.description`, "description_too_long");
      if (amountCents === null || amountCents < LIMITS.minAllocationCents) e(`allocations.${i}.amount`, "amount_invalid");
      return { itemCode: a.itemCode, description, amountCents: amountCents ?? 0 };
    });
    const claimedCents = allocations.reduce((s, a) => s + a.amountCents, 0);
    let partialReason: string | null = null;
    if (receiptAmountCents !== null) {
      if (claimedCents > receiptAmountCents) e("allocations", "claimed_exceeds_receipt");
      else if (claimedCents < receiptAmountCents) {
        partialReason = clean(r.partialReason);
        if (partialReason.length < LIMITS.partialReasonMin || partialReason.length > LIMITS.reasonMaxLen) {
          e("partialReason", "partial_reason_required");
        }
      }
    }
    let exceptionReason: string | null = clean(r.exceptionReason) || clean(r.duplicateAck?.reason) || null;
    if (exceptionReason && (exceptionReason.length < 10 || exceptionReason.length > LIMITS.reasonMaxLen)) {
      e("exceptionReason", "exception_reason_length");
    }

    receipts.push({
      receiptId: rid,
      receiptDate: r.receiptDate,
      merchant,
      noMerchant,
      merchantKey,
      receiptAmountCents: receiptAmountCents ?? 0,
      // colorKeep is dropped (1.14): it no longer changes processing, so it must not change the submission key either.
      files: r.files.map((f) => ("slotId" in f ? { slotId: f.slotId } : { fileId: f.fileId })),
      allocations,
      claimedCents,
      partialReason: partialReason || null,
      exceptionReason,
    });
  }
  if (allocationLines > LIMITS.allocationsPerClaim) errs.push({ field: "receipts", reason: "allocation_total" });
  if (seenFiles.size > LIMITS.filesPerDraft) errs.push({ field: "receipts", reason: "too_many_files" });

  const totalCents = receipts.reduce((s, r) => s + r.claimedCents, 0);
  if (totalCents > LIMITS.maxClaimCents) errs.push({ field: "total", reason: "total_too_large" });

  if (!input.committeeCode) errs.push({ field: "committeeCode", reason: "department_required" });
  if (!input.departmentCode) errs.push({ field: "departmentCode", reason: "department_required" });

  const c = input.claimant;
  const nameKo = clean(c.nameKo);
  const nameEn = clean(c.nameEn);
  const phone = clean(c.phone);
  if (!nameKo || nameKo.length > 40) errs.push({ field: "claimant.nameKo", reason: "name_required" });
  if (!EN_NAME.test(nameEn) || nameEn.length > 60) errs.push({ field: "claimant.nameEn", reason: "name_en_invalid" });
  if (!PHONE.test(phone)) errs.push({ field: "claimant.phone", reason: "phone_invalid" });
  const claimantAddress = normAddress(c.address, "claimant.address", errs);

  let payee: NormalizedForm["payee"] = null;
  if (input.payee) {
    const pn = clean(input.payee.nameEn);
    if (!EN_NAME.test(pn) || pn.length > 60) errs.push({ field: "payee.nameEn", reason: "name_en_invalid" });
    payee = { nameEn: pn, address: normAddress(input.payee.address, "payee.address", errs) };
  }

  // 수표 수취인: 수령인이 다르면 수령인, 아니면 청구인. Mail goes to the payee's address when a payee is given.
  const effectiveAddress = c.delivery === "mail" ? (payee ? payee.address : claimantAddress) : null;
  if (c.delivery === "mail" && !effectiveAddress) {
    errs.push({ field: payee ? "payee.address" : "claimant.address", reason: "address_required" });
  }

  if (errs.length) invalid("form_invalid", "입력 내용을 확인해 주세요.", { errors: errs.slice(0, 60) });

  return {
    committeeCode: input.committeeCode,
    departmentCode: input.departmentCode,
    receipts,
    totalCents,
    claimant: { nameKo, nameEn, phone, delivery: c.delivery, address: claimantAddress },
    payee,
    effectivePayee: { nameEn: payee ? payee.nameEn : nameEn, delivery: c.delivery },
    effectiveAddress,
  };
}
