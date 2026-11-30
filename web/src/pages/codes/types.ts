// Shapes returned by the codes module's functions (functions/src/codes/list.ts, publicCodes.ts).
import type { OrgStatus } from "@shared/types";
export type { OrgStatus };

export interface ListedCommittee {
  code: string;
  name: string;
  slug: string;
  sortOrder: number;
  claimable: boolean;
  active: boolean;
  status: OrgStatus;
  chairId: string | null;
  deactivateReason: string | null;
}

export interface ListedDepartment extends Omit<ListedCommittee, "chairId"> {
  committeeCode: string;
  leaderId: string | null;
  redirectToDeptCode: string | null;
}

export interface ListedItem {
  code: string;
  departmentCode: string;
  committeeCode: string;
  name: string;
  claimable: boolean;
  active: boolean;
  usedCount: number;
}

export interface CodeTree {
  committees: ListedCommittee[];
  departments: ListedDepartment[];
  items: ListedItem[];
  accounts?: Record<string, { status: string; holderName: string | null; openAssignments: number }>;
}

export interface DeactivateResult {
  status: OrgStatus;
  blockers: { unfinishedClaims: number; openAssignments: number; redirectsFrom: string[] };
  accountId: string | null;
}

/** Public list for the claim form (getPublicCodes). Other modules may import this type. */
export interface PublicCodes {
  committees: { code: string; name: string }[];
  departments: { code: string; committeeCode: string; name: string }[];
  items: { code: string; departmentCode: string; name: string }[];
  generatedAt: number;
}

export const ORG_STATUS_TEXT: Record<OrgStatus, string> = {
  active: "사용 중",
  closing: "사용 중지 (종료 대기)",
  closed: "종료",
};

export const ACCOUNT_STATUS_TEXT: Record<string, string> = {
  unregistered: "미등록",
  pending_approval: "승인 대기",
  active: "사용 중",
  resetting: "리셋 중",
  disabled: "정지",
  closed: "종료",
};
