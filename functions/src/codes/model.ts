// codes module: document shapes and validation rules (design.md ch.4, 5.1–5.3, 6.7).
import type { ClaimStatus } from "../shared/constants";
import type { Committee, Department, ItemCode } from "../shared/types";

/**
 * Lifecycle of a committee/department (6.7 "복구와 조직 종료의 직렬화", 9.9).
 * `closing`: deactivated (hidden from new claims) but unfinished claims remain; `closed`: its account is closed.
 * Docs written before this field existed are treated as "active" when `active` is true, else "closing".
 */
export type OrgStatus = "active" | "closing" | "closed";

export interface OrgLifecycle {
  status?: OrgStatus;
  closingAt?: unknown;
  closedAt?: unknown;
  deactivateReason?: string | null;
}

export type CommitteeDoc = Committee & OrgLifecycle;
export type DepartmentDoc = Department & OrgLifecycle;
export type ItemCodeDoc = ItemCode;

export const orgStatusOf = (d: { active: boolean; status?: OrgStatus }): OrgStatus =>
  d.status ?? (d.active ? "active" : "closing");

/** Claims that are not finished (6.7 위원회·부서 종료: `rejected` included; `check_sent` can still be voided). */
export const UNFINISHED_STATUSES: ClaimStatus[] = [
  "dept_review",
  "chair_review",
  "finance_review",
  "check_pending",
  "check_sent",
  "rejected",
];

export const COMMITTEE_CODE_RE = /^[1-9]\d{0,2}$/;
/** Department = committee + "." + one digit (ch.4). */
export const DEPARTMENT_CODE_RE = /^[1-9]\d{0,2}\.\d$/;
/** Item = department code + two or more digits (ch.4, 4.2 항목 코드 추가 검증). */
export const ITEM_CODE_RE = /^[1-9]\d{0,2}\.\d\d{2,6}$/;
/** Account ids are lowercase slugs (appendix A). */
export const SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const SLUG_MAX = 40;
export const NAME_MAX = 60;

const RESERVED_SLUGS = new Set(["admin", "finance", "system", "operator", "claimant"]);

export function isReservedAccountId(id: string): boolean {
  return RESERVED_SLUGS.has(id) || /^finance-\d+$/.test(id) || /^admin-\d+$/.test(id);
}

export const committeeOfDepartment = (deptCode: string) => deptCode.split(".")[0];
export const departmentOfItem = (itemCode: string) => itemCode.slice(0, itemCode.indexOf(".") + 2);

export const chairAccountId = (slug: string) => `${slug}-chair`;

/** Sort codes like 2 < 10, 10.1 < 10.2, 10.101 < 10.102. */
export function compareCodes(a: string, b: string): number {
  const [ai, af = ""] = a.split(".");
  const [bi, bf = ""] = b.split(".");
  const d = Number(ai) - Number(bi);
  if (d !== 0) return d;
  return af < bf ? -1 : af > bf ? 1 : 0;
}

export function cleanName(s: string): string {
  return s.normalize("NFC").replace(/\s+/g, " ").trim();
}
