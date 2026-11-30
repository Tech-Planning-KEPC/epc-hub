// Response shapes of the payments callables (mirrors functions/src/payments/list.ts, deposit.ts, csv.ts).
export interface PendingClaimRow {
  claimId: string;
  claimNo: string;
  round: number;
  totalCents: number;
  committeeName: string;
  departmentName: string;
  claimantNameKo: string;
  submittedAt: number | null;
  blockedByVoid: string[];
}

export interface PendingGroup {
  key: string;
  payeeNameEn: string;
  delivery: "pickup" | "mail";
  address: string;
  claimantEmail: string;
  totalCents: number;
  claims: PendingClaimRow[];
}

export interface PaymentRow {
  paymentId: string;
  status: "sent" | "deposited" | "void";
  checkNumber: string;
  claimIds: string[];
  claimNos: string[];
  payeeNameEn: string;
  delivery: "pickup" | "mail";
  address: string;
  claimantEmailKey: string;
  totalCents: number;
  issuedDate: string;
  sentOn: string;
  daysSinceSent: number;
  sentByName: string | null;
  memo: string;
  remindersSent: number;
  nextReminderOn: string | null;
  blocksNewClaimsFrom: string;
  overdue: boolean;
  deposited: { by: "claimant" | "finance"; byName: string | null; memo: string | null; at: number | null } | null;
  void: { reason: string; physicalStatus: "recovered" | "stop_payment_confirmed" | "pending"; byName: string | null; at: number | null } | null;
}

export interface DepositInfo {
  status: "sent" | "deposited" | "void";
  checkNumber: string;
  totalCents: number;
  issuedDate: string;
  sentOn: string;
  payeeName: string;
  delivery: "pickup" | "mail";
  depositedAt: number | null;
  blocksNewClaimsFrom: string;
  claims: { claimNo: string; departmentName: string; totalCents: number }[];
}

export const PHYSICAL_TEXT: Record<string, string> = {
  recovered: "실물 수표 회수함",
  stop_payment_confirmed: "은행 지급 중지 확인",
  pending: "확인 중",
};
