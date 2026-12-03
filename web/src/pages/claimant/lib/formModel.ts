// Client form model for the claim form (design.md 8.1). Totals are computed the same way as the server
// (5.6: claimedCents = sum of allocations, totalCents = sum of claimedCents) using the shared money parser.
import { LIMITS } from "@shared/constants";
import { parseDollarsToCents } from "@shared/money";
import { normalizeMerchant } from "@shared/merchant";
import { isValidDateString, pacificDate } from "@shared/time";
import { runRefForSubmit, storableReceipt, type ReceiptOcr } from "./ocrState";
import { longDate, tKo, type MsgKey, type TFunc } from "../../../i18n";

export type Delivery = "pickup" | "mail";

export interface UiAddress {
  line1: string;
  line2: string;
  city: string;
  state: string;
  zip: string;
}

export interface UiFile {
  key: string;
  kind: "new" | "existing";
  slotId?: string;
  fileId?: string;
  contentType: string;
  sizeBytes: number;
  sha256?: string;
  previewUrl?: string;
  status: "uploading" | "done" | "error";
  error?: string;
  progress?: number;
  filename?: string;
  /** Object generation from the upload response (metadata.generation): part of the attachment fingerprint (6.9.2). */
  generation?: string;
}

export interface UiAllocation {
  key: string;
  itemCode: string;
  description: string;
  amount: string;
}

export interface UiReceipt {
  receiptId: string;
  receiptDate: string;
  merchant: string;
  noMerchant: boolean;
  receiptAmount: string;
  files: UiFile[];
  allocations: UiAllocation[];
  split: boolean;
  partial: boolean;
  partialReason: string;
  exceptionReason: string | null;
  /**
   * 6.10 [계속 청구] after the own-claim notice: the reason (10+ chars) is sent and used by the server as the 6.8
   * exception reason. Cleared whenever the date, amount or merchant changes. Optional so older stored drafts load.
   */
  duplicateAck?: OwnDupAck | null;
  ocrAckReset?: boolean;
  attachmentGeneration?: number;
  /** 6.9 auto-read bookkeeping of the card (invisible auto-fill marks, request ids). Never stored on the device. */
  ocr?: ReceiptOcr | null;
}

export type OwnStrength = "strong" | "weak";
export interface OwnDupAck {
  kind: "own_strong" | "own_weak";
  reason: string;
}

/** One card's answer from checkOwnDuplicates (functions/src/duplicates/ownCheck.ts). */
export interface OwnCheckResult {
  cardId: string;
  status: "checked" | "unchecked" | "invalid";
  /** sameReceipt: 1.17 "매우 높음" (the server sends it only when the mode allows display). */
  matches: { strength: OwnStrength; claimNo: string; submittedOn: string | null; progress: "in_progress" | "rejected" | "check_pending" | "paid"; sameReceipt?: boolean }[];
  more: number | null;
  partial: boolean;
}

/** Progress of an earlier claim (ko: "진행 중", "반려 후 수정 대기", "수표 발송 대기", "지급 완료"). */
export const PROGRESS_KEY: Record<OwnCheckResult["matches"][number]["progress"], MsgKey> = {
  in_progress: "own.in_progress",
  rejected: "own.rejected",
  check_pending: "own.check_pending",
  paid: "own.paid",
};

/** "2026-0012(2026년 10월 5일 제출, 진행 중)" */
const matchLabel = (t: TFunc, m: OwnCheckResult["matches"][number]) =>
  t("own.label", {
    no: m.claimNo,
    submitted: m.submittedOn ? t("own.submitted", { date: longDate(t, m.submittedOn) }) : "",
    progress: t(PROGRESS_KEY[m.progress]),
  });

/** Notice text of 6.10 처리 흐름 5, one short line (8.1 화면 문구 원칙; previous merchant is never shown). */
export function ownDupNotice(o: OwnCheckResult, t: TFunc = tKo): { lines: string[]; ask: boolean } | null {
  if (o.status === "invalid") return null;
  if (o.status === "unchecked") return { lines: [t("own.unchecked")], ask: false };
  if (!o.matches.length) return o.partial ? { lines: [t("own.partialOnly")], ask: false } : null;
  const what = o.matches.every((m) => m.strength === "weak") ? t("own.whatWeak") : t("own.whatStrong");
  // "외 N건" only when the check was complete; a partial check says so without a count.
  const extra = o.partial ? t("own.extraPartial") : o.more && o.more > 0 ? t("own.extraMore", { n: o.more }) : "";
  const list = (ms: OwnCheckResult["matches"]) => ms.map((m) => matchLabel(t, m)).join(", ");
  // 1.17 ② 보조 판정 "매우 높음": the stronger sentence (6.8 작성 중 본인 확인).
  const same = o.matches.filter((m) => m.sameReceipt);
  if (same.length) {
    const rest = o.matches.filter((m) => !m.sameReceipt);
    const lines = [t("own.same", { nos: same.map((m) => m.claimNo).join(", ") })];
    if (rest.length) lines.push(t("own.match", { list: list(rest), what, extra }));
    else if (extra) lines[0] += extra;
    return { lines, ask: true };
  }
  return { lines: [t("own.match", { list: list(o.matches), what, extra })], ask: true };
}

/** Card values the own-claim check depends on; a different signature means the old result no longer applies. */
export const ownDupSignature = (r: Pick<UiReceipt, "receiptDate" | "receiptAmount" | "merchant" | "noMerchant">) =>
  JSON.stringify([r.receiptDate, r.receiptAmount.trim(), r.noMerchant ? null : r.merchant.trim()]);

/** Date, amount and merchant (or [상호 없음]) are all filled in usable form (6.10 처리 흐름 1). */
export function ownDupReady(r: UiReceipt): boolean {
  const cents = parseDollarsToCents(r.receiptAmount);
  return isValidDateString(r.receiptDate) && cents !== null && cents >= 1 && (r.noMerchant || !!normalizeMerchant(r.merchant));
}

/** Changing date, amount or merchant clears [계속 청구] (6.10 처리 흐름 6). */
export function withOwnDupReset(r: UiReceipt, patch: Partial<UiReceipt>): UiReceipt {
  const next = { ...r, ...patch };
  if (r.duplicateAck && ownDupSignature(r) !== ownDupSignature(next)) next.duplicateAck = null;
  return next;
}

/**
 * The same 6.10 처리 흐름 6 rule for changes made outside the card's own inputs (auto-read fill, photo change
 * replacing or clearing auto-filled values): when date, amount or merchant changed, [계속 청구] is cleared.
 */
export function ownDupResetAfter(prev: UiReceipt, next: UiReceipt): UiReceipt {
  if (next === prev || !next.duplicateAck || ownDupSignature(prev) === ownDupSignature(next)) return next;
  return { ...next, duplicateAck: null };
}

export interface UiForm {
  committeeCode: string;
  departmentCode: string;
  receipts: UiReceipt[];
  claimant: { nameKo: string; nameEn: string; phone: string; delivery: Delivery; address: UiAddress };
  payeeOn: boolean;
  payee: { nameEn: string; address: UiAddress };
}

let seq = 0;
export const newKey = (p: string) => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;
export const emptyAddress = (): UiAddress => ({ line1: "", line2: "", city: "", state: "CA", zip: "" });

export function newReceipt(): UiReceipt {
  return {
    receiptId: newKey("r"),
    receiptDate: "",
    merchant: "",
    noMerchant: false,
    receiptAmount: "",
    files: [],
    allocations: [{ key: newKey("a"), itemCode: "", description: "", amount: "" }],
    split: false,
    partial: false,
    partialReason: "",
    exceptionReason: null,
    duplicateAck: null,
  };
}

export function emptyForm(): UiForm {
  return {
    committeeCode: "",
    departmentCode: "",
    receipts: [newReceipt()],
    claimant: { nameKo: "", nameEn: "", phone: "", delivery: "pickup", address: emptyAddress() },
    payeeOn: false,
    payee: { nameEn: "", address: emptyAddress() },
  };
}

/** With a single allocation and no partial claim, the allocation equals the receipt amount. */
export const autoAllocation = (r: UiReceipt) => r.allocations.length === 1 && !r.partial && !r.split;

export function allocationAmounts(r: UiReceipt): (number | null)[] {
  if (autoAllocation(r)) return [parseDollarsToCents(r.receiptAmount)];
  return r.allocations.map((a) => parseDollarsToCents(a.amount));
}

export function claimedCents(r: UiReceipt): number {
  return allocationAmounts(r).reduce<number>((s, c) => s + (c ?? 0), 0);
}

export const totalCents = (f: UiForm) => f.receipts.reduce((s, r) => s + claimedCents(r), 0);

export interface CardProblem {
  field: string;
  text: string;
}

/** Client-side checks mirroring the server rules (the server re-validates everything). */
export function receiptProblems(r: UiReceipt, today = pacificDate(new Date()), t: TFunc = tKo): CardProblem[] {
  const p: CardProblem[] = [];
  if (!r.files.length) p.push({ field: "files", text: t("prob.files") });
  if (r.files.some((f) => f.status === "uploading")) p.push({ field: "files", text: t("prob.uploading") });
  if (r.files.some((f) => f.status === "error")) p.push({ field: "files", text: t("prob.uploadErr") });
  if (!isValidDateString(r.receiptDate)) p.push({ field: "receiptDate", text: t("prob.date") });
  else if (r.receiptDate > today) p.push({ field: "receiptDate", text: t("prob.dateFuture") });
  if (!r.noMerchant) {
    if (!r.merchant.trim() || !normalizeMerchant(r.merchant)) p.push({ field: "merchant", text: t("prob.merchant") });
    else if (r.merchant.trim().length > LIMITS.merchantMaxLen) p.push({ field: "merchant", text: t("prob.merchantLen") });
  }
  const receipt = parseDollarsToCents(r.receiptAmount);
  if (receipt === null || receipt < 1) p.push({ field: "receiptAmount", text: t("prob.amount") });
  else if (receipt > LIMITS.maxReceiptCents) p.push({ field: "receiptAmount", text: t("prob.amountMax") });
  r.allocations.forEach((a, i) => {
    if (!a.itemCode) p.push({ field: `alloc.${i}.item`, text: t("prob.item") });
    if (!a.description.trim()) p.push({ field: `alloc.${i}.desc`, text: t("prob.desc") });
    else if (a.description.trim().length > LIMITS.descriptionMaxLen) p.push({ field: `alloc.${i}.desc`, text: t("prob.descLen") });
  });
  const amounts = allocationAmounts(r);
  if (amounts.some((c) => c === null || c < 1)) p.push({ field: "allocations", text: t("prob.split") });
  const claimed = claimedCents(r);
  if (receipt !== null && claimed > receipt) p.push({ field: "allocations", text: t("prob.over") });
  if (receipt !== null && claimed < receipt && claimed > 0) {
    const len = r.partialReason.trim().length;
    if (len < LIMITS.partialReasonMin) p.push({ field: "partialReason", text: t("prob.partial") });
  }
  if (r.exceptionReason !== null && r.exceptionReason.trim().length < 10) {
    p.push({ field: "exceptionReason", text: t("prob.exception") });
  }
  if (r.duplicateAck && r.duplicateAck.reason.trim().length < 10) {
    p.push({ field: "duplicateAck", text: t("prob.dupAck") });
  }
  return p;
}

/** DOM id of a receipt card field (error summary links and Field ids). */
export function receiptFieldId(receiptId: string, field: string): string {
  const m = /^alloc\.(\d+)\.(item|desc|amount)$/.exec(field);
  if (m) return `${receiptId}-${m[2]}-${m[1]}`;
  const map: Record<string, string> = {
    files: "files",
    receiptDate: "date",
    merchant: "merchant",
    receiptAmount: "amount",
    allocations: "amount-0",
    partialReason: "partial-reason",
    exceptionReason: "exception",
    duplicateAck: "dupack",
  };
  return `${receiptId}-${map[field] ?? "files"}`;
}

/** Claimant/payee problems; `field` is the DOM id of the field to fix. */
export function claimantProblemList(f: UiForm, t: TFunc = tKo): CardProblem[] {
  const p: CardProblem[] = [];
  const c = f.claimant;
  if (!c.nameKo.trim()) p.push({ field: "cl-nameko", text: t("prob.nameKo") });
  if (!/^[A-Za-z][A-Za-z .,'-]*$/.test(c.nameEn.trim())) p.push({ field: "cl-nameen", text: t("prob.nameEn") });
  if (!/^[0-9+()\-. ]{7,25}$/.test(c.phone.trim())) p.push({ field: "cl-phone", text: t("prob.phone") });
  if (f.payeeOn && !/^[A-Za-z][A-Za-z .,'-]*$/.test(f.payee.nameEn.trim())) p.push({ field: "cl-payee", text: t("prob.payee") });
  if (c.delivery === "mail") {
    const a = f.payeeOn ? f.payee.address : c.address;
    const pre = f.payeeOn ? "cl-paddr" : "cl-addr";
    const bad =
      !a.line1.trim() ? "l1" : !a.city.trim() ? "city" : !/^[A-Za-z]{2}$/.test(a.state.trim()) ? "st" : !/^\d{5}(-\d{4})?$/.test(a.zip.trim()) ? "zip" : null;
    if (bad) p.push({ field: `${pre}-${bad}`, text: f.payeeOn ? t("prob.payeeAddr") : t("prob.addr") });
  }
  return p;
}

export function claimantProblems(f: UiForm, t: TFunc = tKo): string[] {
  return claimantProblemList(f, t).map((x) => x.text);
}

/** One entry of the error summary: the text and the DOM id of the field to fix (none for claim-wide limits). */
export interface FormProblem {
  text: string;
  target?: string;
  /** Where to go when `target` is not on screen (the receipt card). */
  fallback?: string;
}

/** DOM id of a receipt card. */
export const receiptCardDomId = (receiptId: string) => `receipt-card-${receiptId}`;

/** Everything that keeps [확인 화면으로] from going on, in screen order (8.3.3 Field: 오류 요약). */
export function formProblemList(f: UiForm, today = pacificDate(new Date()), t: TFunc = tKo): FormProblem[] {
  const p: FormProblem[] = [];
  if (!f.committeeCode) p.push({ text: t("prob.committee"), target: "cl-committee" });
  else if (!f.departmentCode) p.push({ text: t("prob.dept"), target: "cl-dept" });
  if (!f.receipts.length) p.push({ text: t("prob.noReceipts") });
  if (f.receipts.length > LIMITS.receiptsPerClaim) p.push({ text: t("prob.maxReceipts") });
  const lines = f.receipts.reduce((s, r) => s + r.allocations.length, 0);
  if (lines > LIMITS.allocationsPerClaim) p.push({ text: t("prob.allocTotal") });
  if (totalCents(f) > LIMITS.maxClaimCents) p.push({ text: t("prob.totalMax") });
  f.receipts.forEach((r, i) => {
    const seen = new Set<string>();
    for (const x of receiptProblems(r, today, t)) {
      if (seen.has(x.text)) continue;
      seen.add(x.text);
      p.push({ text: t("prob.inReceipt", { n: i + 1, text: x.text }), target: receiptFieldId(r.receiptId, x.field), fallback: receiptCardDomId(r.receiptId) });
    }
  });
  for (const x of claimantProblemList(f, t)) p.push({ text: x.text, target: x.field });
  return p;
}

export function formProblems(f: UiForm, t: TFunc = tKo): string[] {
  return formProblemList(f, undefined, t).map((x) => x.text);
}

const addr = (a: UiAddress) => ({ line1: a.line1, line2: a.line2 || null, city: a.city, state: a.state, zip: a.zip });

/** Shape expected by submitClaim/resubmitClaim (functions/src/claimant/form.ts). */
export function toServerForm(f: UiForm) {
  return {
    committeeCode: f.committeeCode,
    departmentCode: f.departmentCode,
    receipts: f.receipts.map((r) => ({
      receiptId: r.receiptId,
      receiptDate: r.receiptDate,
      merchant: r.noMerchant ? null : r.merchant,
      noMerchant: r.noMerchant,
      receiptAmount: r.receiptAmount,
      files: r.files.map((x) => (x.kind === "existing" ? { fileId: x.fileId! } : { slotId: x.slotId! })),
      allocations: r.allocations.map((a) => ({
        itemCode: a.itemCode,
        description: a.description,
        amount: autoAllocation(r) ? r.receiptAmount : a.amount,
      })),
      partialReason: claimedCents(r) < (parseDollarsToCents(r.receiptAmount) ?? 0) ? r.partialReason : null,
      exceptionReason: r.exceptionReason?.trim() ? r.exceptionReason : null,
      // Only the reason matters to the server (it becomes the exception reason when exceptionReason is empty).
      duplicateAck: r.duplicateAck?.reason.trim() ? { kind: r.duplicateAck.kind, reason: r.duplicateAck.reason } : null,
      // 6.9.7: the card's last auto-read run key, for statistics only (not part of the submission key).
      runRef: runRefForSubmit(r),
    })),
    claimant: {
      nameKo: f.claimant.nameKo,
      nameEn: f.claimant.nameEn,
      phone: f.claimant.phone,
      delivery: f.claimant.delivery,
      // 숨은 값 제출 금지 (8.1): the claimant address only goes when the check is mailed to the claimant.
      address: f.claimant.delivery === "mail" && !f.payeeOn ? addr(f.claimant.address) : null,
    },
    payee: f.payeeOn ? { nameEn: f.payee.nameEn, address: f.claimant.delivery === "mail" ? addr(f.payee.address) : null } : null,
  };
}

/**
 * Text-only copy for device storage (no files, no exception or [계속 청구] reasons). Form values are kept as they are,
 * auto-filled ones included; no auto-read bookkeeping (6.9.1 기기 임시 저장).
 */
export function textOnly(f: UiForm): UiForm {
  return { ...f, receipts: f.receipts.map((r) => ({ ...storableReceipt(r), files: [], exceptionReason: null, duplicateAck: null, ocrAckReset: undefined, attachmentGeneration: undefined })) };
}

export const centsToInput = (c: number) => (c / 100).toFixed(2);
