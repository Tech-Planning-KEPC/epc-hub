// Claim status → label, badge tone and progress step (design 8.3.2 status colors, 8.3.3 Steps).
// Labels come from the i18n tables (ko.ts "status.*", "step.*"); the constants below are the Korean ones.
import { CLAIM_STATUSES, type ClaimStatus } from "@shared/constants";
import { tKo, type TFunc } from "../i18n";

export type StatusTone = "wait" | "info" | "done" | "rejected" | "cancelled";

/** Status label in the language of `t` (unknown values are shown as they are). */
export function statusLabel(t: TFunc, status: ClaimStatus | string): string {
  return (CLAIM_STATUSES as readonly string[]).includes(status) ? t(`status.${status as ClaimStatus}`) : status;
}

export const CLAIM_STATUS_LABEL: Record<ClaimStatus, string> = Object.fromEntries(
  CLAIM_STATUSES.map((s) => [s, tKo(`status.${s}`)]),
) as Record<ClaimStatus, string>;

export const CLAIM_STATUS_TONE: Record<ClaimStatus, StatusTone> = {
  dept_review: "wait",
  chair_review: "wait",
  finance_review: "wait",
  check_pending: "wait",
  check_sent: "info",
  deposited: "done",
  rejected: "rejected",
  cancelled: "cancelled",
};

const STEP_KEYS = ["step.0", "step.1", "step.2", "step.3", "step.4", "step.5"] as const;

/** The six progress steps shown by <Steps>, in the language of `t`. */
export const stepNames = (t: TFunc = tKo): string[] => STEP_KEYS.map((k) => t(k));

/** The six progress steps (Korean). Step 0 (작성) is always done for a submitted claim. */
export const STEP_NAMES = ["작성", "부장 승인", "위원장 승인", "재정부 승인", "수표 발송", "입금 완료"] as const;

/**
 * Step index (1–5) of an in-progress or finished claim; null for rejected/cancelled. The current step is the one the
 * claim is waiting for: check_pending waits for 수표 발송, check_sent waits for 입금 완료, deposited finishes it.
 */
export function stepIndexForStatus(status: ClaimStatus): number | null {
  const i = (["dept_review", "chair_review", "finance_review", "check_pending", "check_sent"] as ClaimStatus[]).indexOf(status);
  if (status === "deposited") return 5;
  return i < 0 ? null : i + 1;
}

/** Screen-reader text for the steps, e.g. "6단계 중 3단계: 재정부 승인 대기". */
export function stepsAriaText(current: number, label: string, t: TFunc = tKo): string {
  return t("steps.aria", { total: STEP_KEYS.length, n: current + 1, label });
}
