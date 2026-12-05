// Result of submitClaim / resubmitClaim (functions/src/claimant/submit.ts SubmitResult).
import { receiptFieldId, type UiForm } from "./formModel";
import type { ClaimFocus } from "./useClaimStageFocus";
import { ApiError } from "./api";
import { hasKey, tKo, type TFunc } from "../../../i18n";
import { errorMessage, reasonText } from "../../../i18n/errors";

export type SubmitResult =
  | { ok: true; claimId: string; claimNo: string; round: number }
  | { ok: false; reason: "duplicate"; conflicts: { receiptId: string; kind: string; sameReceipt?: boolean }[] }
  | { ok: false; reason: "duplicate_limit" };

/** Field reason → text; unknown reasons use the reason-code text (errorText / en.ts). */
function fieldText(t: TFunc, reason: string): string {
  const key = `field.${reason}`;
  return hasKey(key) ? t(key) : reasonText(t, reason);
}

export function submitErrorText(e: unknown, t: TFunc = tKo): string {
  if (e instanceof ApiError) {
    if (e.reason === "form_invalid" && Array.isArray(e.details?.errors) && e.details.errors.length) {
      const texts = [...new Set((e.details.errors as { reason: string }[]).map((x) => fieldText(t, x.reason)))];
      return texts.join(" ");
    }
    return errorMessage(t, e, "submit.network");
  }
  return t("submit.network");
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

const formFieldId: Record<string, string> = {
  committeeCode: "cl-committee",
  departmentCode: "cl-dept",
  "claimant.nameKo": "cl-nameko",
  "claimant.nameEn": "cl-nameen",
  "claimant.phone": "cl-phone",
  "payee.nameEn": "cl-payee",
};
const addressFieldSuffix: Record<string, string> = { line1: "l1", line2: "l2", city: "city", state: "st", zip: "zip" };

export function invalidFormTargets(error: ApiError): ClaimFocus[] {
  if (!Array.isArray(error.details?.errors)) return [];
  return error.details.errors.map(({ receiptId, field }: { receiptId?: string; field: string }) => {
    if (receiptId) {
      const allocation = /^allocations\.(\d+)\.(itemCode|description|amount)$/.exec(field);
      const allocationFields: Record<string, string> = { itemCode: "item", description: "desc", amount: "amount" };
      const receiptField = allocation ? `alloc.${allocation[1]}.${allocationFields[allocation[2]]}` : field;
      return { receiptId, fieldId: receiptField === "receiptId" ? undefined : receiptFieldId(receiptId, receiptField), invalid: true };
    }
    const address = /^(claimant|payee)\.address(?:\.(\w+))?$/.exec(field);
    const fieldId = address
      ? `cl-${address[1] === "payee" ? "paddr" : "addr"}-${addressFieldSuffix[address[2]] ?? "l1"}`
      : formFieldId[field];
    return { fieldId };
  });
}

export function unavailableFormTargets(items: { receiptId?: string; itemCode: string }[], form: UiForm): ClaimFocus[] {
  return form.receipts.flatMap((receipt) =>
    receipt.allocations.flatMap((allocation, index) =>
      items.some((item) => (!item.receiptId || item.receiptId === receipt.receiptId) && item.itemCode === allocation.itemCode)
        ? [{ receiptId: receipt.receiptId, fieldId: receiptFieldId(receipt.receiptId, `alloc.${index}.item`) }]
        : [],
    ),
  );
}
