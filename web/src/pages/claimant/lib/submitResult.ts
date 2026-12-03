// Result of submitClaim / resubmitClaim (functions/src/claimant/submit.ts SubmitResult).
import { ApiError } from "../../../lib/api";
import { errorText } from "../../../lib/errors";

export type SubmitResult =
  | { ok: true; claimId: string; claimNo: string; round: number }
  | { ok: false; reason: "duplicate"; conflicts: { receiptId: string; kind: string; sameReceipt?: boolean }[] }
  | { ok: false; reason: "duplicate_limit" };

const FIELD_TEXT: Record<string, string> = {
  receipt_count: "영수증은 1~20개여야 합니다.",
  allocation_total: "항목 배분은 청구서 전체에서 50줄까지입니다.",
  total_too_large: "청구 합계는 $999,999.99까지입니다.",
  date_in_future: "오늘 이후 날짜의 영수증이 있습니다.",
  date_invalid: "영수증 날짜를 확인해 주세요.",
  merchant_required: "상호를 넣거나 [상호 없음]을 골라 주세요.",
  amount_invalid: "금액은 0.01 이상, 소수 둘째 자리까지 넣어 주세요.",
  amount_too_large: "영수증 금액은 $99,999.99까지입니다.",
  claimed_exceeds_receipt: "청구 금액이 영수증 금액보다 많은 영수증이 있습니다.",
  partial_reason_required: "일부만 청구하는 이유를 5자 이상 적어 주세요.",
  exception_reason_length: "다른 영수증인 이유는 10자 이상 적어 주세요.",
  file_count: "영수증마다 파일은 1~3개입니다.",
  file_repeated: "같은 파일을 두 번 붙일 수 없습니다.",
  name_en_invalid: "영문 이름을 영어로 넣어 주세요.",
  phone_invalid: "전화번호를 확인해 주세요.",
  address_required: "우편 주소를 넣어 주세요.",
  address_invalid: "우편 주소를 확인해 주세요.",
};

export function submitErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.reason === "form_invalid" && Array.isArray(e.details?.errors) && e.details.errors.length) {
      const texts = [...new Set((e.details.errors as { reason: string }[]).map((x) => FIELD_TEXT[x.reason] ?? errorText(x.reason)))];
      return texts.join(" ");
    }
    return e.message;
  }
  return "제출하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요. (같은 내용으로 다시 눌러도 두 번 제출되지 않습니다.)";
}

/**
 * Conflict kinds per card for ReceiptCard. A ② conflict judged "매우 높음" (1.17, sameReceipt) adds the display marker
 * "same_receipt" first, so the card says "같은 영수증으로 보입니다" above the usual ② message.
 */
export function conflictKindsByCard<K extends string>(conflicts: { receiptId: string; kind: string; sameReceipt?: boolean }[]): Record<string, K[]> {
  const m: Record<string, K[]> = {};
  for (const c of conflicts) {
    const list = (m[c.receiptId] ??= []);
    if (c.sameReceipt && !list.includes("same_receipt" as K)) list.unshift("same_receipt" as K);
    if (!list.includes(c.kind as K)) list.push(c.kind as K);
  }
  return m;
}
