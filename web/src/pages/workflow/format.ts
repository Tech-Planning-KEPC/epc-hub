// Display helpers and client-side claim types for the workflow screens.
import type { ClaimStatus, Stage } from "@shared/constants";
import type { Claim, StampedActor } from "@shared/types";
import { formatCents } from "@shared/money";

export { formatCents };

export const STATUS_LABEL: Record<ClaimStatus, string> = {
  dept_review: "부장 승인 대기",
  chair_review: "위원장 승인 대기",
  finance_review: "재정부 확인 대기",
  check_pending: "수표 발송 대기",
  check_sent: "수표 발송됨",
  deposited: "완료",
  rejected: "반려",
  cancelled: "취소",
};

export const STATUS_BADGE: Record<ClaimStatus, string> = {
  dept_review: "warn",
  chair_review: "warn",
  finance_review: "warn",
  check_pending: "",
  check_sent: "",
  deposited: "ok",
  rejected: "danger",
  cancelled: "danger",
};

export const STAGE_LABEL: Record<Stage, string> = { dept: "부장", chair: "위원장", finance: "재정부" };

/** Approval record as written by approveClaim (adds label/via/onBehalfOfDeptName to the shared stamp). */
export type ApprovalRecord = StampedActor & { label?: string; via?: string; onBehalfOfDeptName?: string | null };

export type WorkflowClaim = Omit<Claim, "assignee" | "approvals"> & {
  id: string;
  assignee: (Omit<NonNullable<Claim["assignee"]>, "role"> & { role: "finance" | "admin_queue" | null }) | null;
  approvals: { dept: ApprovalRecord | null; chair: ApprovalRecord | null; finance: ApprovalRecord | null };
};

type TsLike = { toMillis(): number } | null | undefined;

export function fmtDateTime(t: TsLike | number): string {
  const ms = typeof t === "number" ? t : t?.toMillis?.();
  if (!ms) return "";
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

export function fmtDate(t: TsLike | number): string {
  const ms = typeof t === "number" ? t : t?.toMillis?.();
  if (!ms) return "";
  return new Intl.DateTimeFormat("ko-KR", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(ms),
  );
}

export const isOldReceipt = (date: string) => {
  const d = new Date(date + "T00:00:00Z").getTime();
  return Date.now() - d > 365 * 86_400_000;
};

/** "리다이렉트: 새생명전도부" badge text, or null (6.3). */
export const redirectBadge = (c: Pick<WorkflowClaim, "assignee" | "departmentName">) =>
  c.assignee?.via === "redirect" ? `리다이렉트: ${c.departmentName}` : null;

/** Electronic approval line for detail and print (12.1). */
export function approvalLine(a: ApprovalRecord | null | undefined): string {
  if (!a) return "";
  const who = [a.label, a.holderName].filter(Boolean).join(" ");
  const behalf = a.onBehalfOfDeptName ? ` (${a.onBehalfOfDeptName} 대신 승인)` : "";
  return `전자 승인: ${who}${behalf}, ${fmtDateTime(a.at)}`;
}
