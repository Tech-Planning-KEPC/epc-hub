// Korean labels for claim states and events on claimant screens.
export const STATUS_TEXT: Record<string, string> = {
  dept_review: "부장 승인 대기",
  chair_review: "위원장 승인 대기",
  finance_review: "재정부 확인 대기",
  check_pending: "수표 발송 대기",
  check_sent: "수표 발송됨 (디파짓 대기)",
  deposited: "완료",
  rejected: "반려됨",
  cancelled: "취소됨",
};

export const STAGE_TEXT: Record<string, string> = { dept: "부장", chair: "위원장", finance: "재정부" };

export function eventText(type: string, stage: string | null): string {
  const s = stage ? STAGE_TEXT[stage] ?? "" : "";
  switch (type) {
    case "submitted": return "제출";
    case "resubmitted": return "다시 제출";
    case "approved": return `${s} 승인`;
    case "rejected": return `${s} 반려`;
    case "cancelled": return "청구 취소";
    case "restored": return "취소 복구";
    case "redirected":
    case "reassigned": return "담당자 변경";
    case "check_sent": return "수표 발송";
    case "deposit_reminder": return "디파짓 안내";
    case "deposited": return "디파짓 완료";
    case "payment_void": return "수표 무효 처리";
    default: return "기록";
  }
}

export const STEPS = ["dept_review", "chair_review", "finance_review", "check_pending", "check_sent", "deposited"] as const;
export const STEP_TEXT = ["부장", "위원장", "재정부", "수표 준비", "수표 발송", "완료"];

export const fmtTime = (ms: number | null) =>
  ms === null ? "" : new Intl.DateTimeFormat("ko-KR", { timeZone: "America/Los_Angeles", dateStyle: "medium", timeStyle: "short" }).format(new Date(ms));
