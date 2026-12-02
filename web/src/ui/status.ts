// Claim status → Korean label, badge tone and progress step (design 8.3.2 status colors, 8.3.3 Steps).
import type { ClaimStatus } from "@shared/constants";

export type StatusTone = "wait" | "info" | "done" | "rejected" | "cancelled";

export const CLAIM_STATUS_LABEL: Record<ClaimStatus, string> = {
  dept_review: "부장 승인 대기",
  chair_review: "위원장 승인 대기",
  finance_review: "재정부 승인 대기",
  check_pending: "수표 준비",
  check_sent: "수표 발송됨",
  deposited: "완료",
  rejected: "반려됨",
  cancelled: "취소됨",
};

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

/** The six progress steps shown by <Steps>. */
export const STEP_NAMES = ["부장", "위원장", "재정부", "수표 준비", "수표 발송", "완료"] as const;

/** Step index (0–5) of an in-progress or finished claim; null for rejected/cancelled. */
export function stepIndexForStatus(status: ClaimStatus): number | null {
  const i = (["dept_review", "chair_review", "finance_review", "check_pending", "check_sent", "deposited"] as ClaimStatus[]).indexOf(status);
  return i < 0 ? null : i;
}

/** Screen-reader text for the steps, e.g. "6단계 중 3단계: 재정부 승인 대기". */
export function stepsAriaText(current: number, label: string): string {
  return `${STEP_NAMES.length}단계 중 ${current + 1}단계: ${label}`;
}
