// Client form model for the claim form (design.md 8.1). Totals are computed the same way as the server
// (5.6: claimedCents = sum of allocations, totalCents = sum of claimedCents) using the shared money parser.
import { LIMITS } from "@shared/constants";
import { parseDollarsToCents } from "@shared/money";
import { normalizeMerchant } from "@shared/merchant";
import { isValidDateString, pacificDate } from "@shared/time";
import { runRefForSubmit, storableReceipt, type ReceiptOcr } from "./ocrState";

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
  /** [컬러로 보관] for a new photo (6.11). Default false = the server stores a greyscale copy. */
  colorKeep?: boolean;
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
  /** 6.9 auto-read state of the card (provenance per field, last read, request bookkeeping). Never stored on the device. */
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
  matches: { strength: OwnStrength; claimNo: string; submittedOn: string | null; progress: "in_progress" | "rejected" | "check_pending" | "paid" }[];
  more: number | null;
  partial: boolean;
}

export const PROGRESS_TEXT: Record<OwnCheckResult["matches"][number]["progress"], string> = {
  in_progress: "진행 중",
  rejected: "반려 후 수정 대기",
  check_pending: "수표 발송 대기",
  paid: "지급 완료",
};

/** "2026-10-05" -> "2026년 10월 5일" */
export const koreanDate = (d: string | null) => {
  const m = d ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(d) : null;
  return m ? `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일` : "";
};

const matchLabel = (m: OwnCheckResult["matches"][number]) =>
  `${m.claimNo}(${m.submittedOn ? `${koreanDate(m.submittedOn)} 제출, ` : ""}${PROGRESS_TEXT[m.progress]})`;

/** Notice text of 6.10 처리 흐름 5 (previous merchant is never shown). */
export function ownDupNotice(o: OwnCheckResult): { lines: string[]; ask: boolean } | null {
  if (o.status === "invalid") return null;
  if (o.status === "unchecked") return { lines: ["본인 청구 확인을 하지 못했습니다. 제출 때 다시 확인합니다."], ask: false };
  if (!o.matches.length) return o.partial ? { lines: ["일부만 확인했습니다. 제출 때 다시 확인합니다."], ask: false } : null;
  const what = o.matches.every((m) => m.strength === "weak") ? "날짜·금액이 같습니다(한쪽이 상호 없음)" : "날짜·상호·금액이 같습니다";
  const lines =
    o.matches.length === 1
      ? [`이전에 청구한 ${matchLabel(o.matches[0])}의 영수증과 ${what}.`]
      : [`이전에 청구한 ${o.matches.map(matchLabel).join(", ")}의 영수증과 ${what}.`];
  if (o.partial) lines.unshift("확인한 범위에서 찾은 일치입니다. 일부만 확인했습니다.");
  else if (o.more && o.more > 0) lines.push(`외 ${o.more}건이 더 있습니다.`);
  lines.push("같은 영수증이면 빼 주세요.");
  return { lines, ask: true };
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
 * The same 6.10 처리 흐름 6 rule for changes made outside the card's own inputs (auto-read fill, [사진과 일치, 적용],
 * photo change / switch off clearing auto values): when date, amount or merchant changed, [계속 청구] is cleared.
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
export function receiptProblems(r: UiReceipt, today = pacificDate(new Date())): CardProblem[] {
  const p: CardProblem[] = [];
  if (!r.files.length) p.push({ field: "files", text: "영수증 사진이나 PDF를 1개 이상 올려 주세요." });
  if (r.files.some((f) => f.status === "uploading")) p.push({ field: "files", text: "파일을 올리는 중입니다." });
  if (r.files.some((f) => f.status === "error")) p.push({ field: "files", text: "올리지 못한 파일을 빼 주세요." });
  if (!isValidDateString(r.receiptDate)) p.push({ field: "receiptDate", text: "영수증 날짜를 넣어 주세요." });
  else if (r.receiptDate > today) p.push({ field: "receiptDate", text: "오늘 이후 날짜는 넣을 수 없습니다." });
  if (!r.noMerchant) {
    if (!r.merchant.trim() || !normalizeMerchant(r.merchant)) p.push({ field: "merchant", text: "상호를 넣거나 [상호 없음]을 골라 주세요." });
    else if (r.merchant.trim().length > LIMITS.merchantMaxLen) p.push({ field: "merchant", text: "상호는 60자까지입니다." });
  }
  const receipt = parseDollarsToCents(r.receiptAmount);
  if (receipt === null || receipt < 1) p.push({ field: "receiptAmount", text: "영수증 금액을 0.01 이상, 소수 둘째 자리까지 넣어 주세요." });
  else if (receipt > LIMITS.maxReceiptCents) p.push({ field: "receiptAmount", text: "영수증 금액은 $99,999.99까지입니다." });
  r.allocations.forEach((a, i) => {
    if (!a.itemCode) p.push({ field: `alloc.${i}`, text: "항목을 골라 주세요." });
    if (!a.description.trim()) p.push({ field: `alloc.${i}`, text: "사용 내역을 적어 주세요." });
    else if (a.description.trim().length > LIMITS.descriptionMaxLen) p.push({ field: `alloc.${i}`, text: "사용 내역은 200자까지입니다." });
  });
  const amounts = allocationAmounts(r);
  if (amounts.some((c) => c === null || c < 1)) p.push({ field: "allocations", text: "나눈 금액을 0.01 이상으로 넣어 주세요." });
  const claimed = claimedCents(r);
  if (receipt !== null && claimed > receipt) p.push({ field: "allocations", text: "청구 금액이 영수증 금액보다 많습니다." });
  if (receipt !== null && claimed < receipt && claimed > 0) {
    const len = r.partialReason.trim().length;
    if (len < LIMITS.partialReasonMin) p.push({ field: "partialReason", text: "영수증 금액보다 적게 청구하는 이유를 5자 이상 적어 주세요." });
  }
  if (r.exceptionReason !== null && r.exceptionReason.trim().length < 10) {
    p.push({ field: "exceptionReason", text: "다른 영수증인 이유를 10자 이상 적어 주세요." });
  }
  if (r.duplicateAck && r.duplicateAck.reason.trim().length < 10) {
    p.push({ field: "duplicateAck", text: "계속 청구하는 이유를 10자 이상 적어 주세요." });
  }
  return p;
}

export function claimantProblems(f: UiForm): string[] {
  const p: string[] = [];
  const c = f.claimant;
  if (!c.nameKo.trim()) p.push("한글 이름을 넣어 주세요.");
  if (!/^[A-Za-z][A-Za-z .,'-]*$/.test(c.nameEn.trim())) p.push("영문 이름을 영어로 넣어 주세요 (수표에 적히는 이름).");
  if (!/^[0-9+()\-. ]{7,25}$/.test(c.phone.trim())) p.push("전화번호를 넣어 주세요.");
  if (f.payeeOn && !/^[A-Za-z][A-Za-z .,'-]*$/.test(f.payee.nameEn.trim())) p.push("수령인 영문 이름을 넣어 주세요.");
  if (c.delivery === "mail") {
    const a = f.payeeOn ? f.payee.address : c.address;
    if (!a.line1.trim() || !a.city.trim() || !/^[A-Za-z]{2}$/.test(a.state.trim()) || !/^\d{5}(-\d{4})?$/.test(a.zip.trim())) {
      p.push(f.payeeOn ? "수령인 우편 주소를 모두 넣어 주세요." : "우편 주소를 모두 넣어 주세요.");
    }
  }
  return p;
}

export function formProblems(f: UiForm): string[] {
  const p: string[] = [];
  if (!f.committeeCode || !f.departmentCode) p.push("위원회와 부서를 골라 주세요.");
  if (!f.receipts.length) p.push("영수증을 1개 이상 추가해 주세요.");
  if (f.receipts.length > LIMITS.receiptsPerClaim) p.push("영수증은 20개까지입니다.");
  const lines = f.receipts.reduce((s, r) => s + r.allocations.length, 0);
  if (lines > LIMITS.allocationsPerClaim) p.push("항목 배분은 청구서 전체에서 50줄까지입니다.");
  if (totalCents(f) > LIMITS.maxClaimCents) p.push("청구 합계는 $999,999.99까지입니다.");
  if (f.receipts.some((r) => receiptProblems(r).length)) p.push("영수증 카드의 빨간 안내를 확인해 주세요.");
  return [...p, ...claimantProblems(f)];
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
      files: r.files.map((x) => (x.kind === "existing" ? { fileId: x.fileId! } : { slotId: x.slotId!, colorKeep: !!x.colorKeep })),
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
      address: f.claimant.delivery === "mail" && !f.payeeOn ? addr(f.claimant.address) : f.claimant.address.line1 ? addr(f.claimant.address) : null,
    },
    payee: f.payeeOn ? { nameEn: f.payee.nameEn, address: f.claimant.delivery === "mail" ? addr(f.payee.address) : null } : null,
  };
}

/**
 * Text-only copy for device storage (no files, no exception or [계속 청구] reasons). Only confirmed values are kept:
 * auto-read values not yet confirmed or needing a new check, and the read results, are dropped (6.9.1 기기 임시 저장).
 */
export function textOnly(f: UiForm): UiForm {
  return { ...f, receipts: f.receipts.map((r) => ({ ...storableReceipt(r), files: [], exceptionReason: null, duplicateAck: null })) };
}

export const centsToInput = (c: number) => (c / 100).toFixed(2);
