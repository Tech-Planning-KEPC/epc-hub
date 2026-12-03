// Types of admin workflow functions (functions/src/claims/admin.ts).
export interface TargetView {
  accountId: string;
  accountType: "dept" | "chair";
  label: string;
  holderName: string | null;
}

export interface QueueItem {
  claimId: string;
  claimNo: string;
  round: number;
  status: string;
  stage: "dept" | "chair" | "finance" | null;
  committeeCode: string;
  committeeName: string;
  departmentName: string;
  totalCents: number;
  submittedAt: number | null;
  assignee: { accountId: string | null; accountStatus: string | null; via: string; role: string | null; since: number | null } | null;
  inAdminQueue: boolean;
  canReject: boolean;
  rejectableAt: number | null;
  targets: TargetView[];
}

export interface AdminQueueResult {
  queue?: QueueItem[];
  noHandler?: QueueItem[];
  finance?: { activeAccounts: number; openWork: number };
  item?: QueueItem | null;
}

export const ACCOUNT_STATUS_LABEL: Record<string, string> = {
  active: "사용 중",
  unregistered: "미등록",
  pending_approval: "승인 대기",
  resetting: "리셋 중",
  disabled: "정지",
  closed: "종료",
  missing: "없음",
};
