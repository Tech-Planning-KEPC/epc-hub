// Pure helpers for 내 청구 목록 and 개인 조회 (design 8.1, 8.3.4 ⑥⑦, 10.3 listMyClaims). No storage: the list and its
// tokens live only in the page's memory.
import type { ClaimStatus } from "@shared/constants";
import { CLAIM_STATUS_LABEL, STEP_NAMES, stepIndexForStatus } from "../../../ui/status";

export interface MyClaimItem {
  claimId: string;
  claimNo: string;
  submittedAt: number;
  committeeName: string;
  departmentName: string;
  totalCents: number;
  status: ClaimStatus;
  round: number;
  token: string;
}

export interface MyClaimsList {
  /** When the list and every token it handed out expire (ms). */
  expiresAt: number;
  /** More claims exist than the server listed. */
  more: boolean;
  groups: { todo: MyClaimItem[]; active: MyClaimItem[]; done: MyClaimItem[] };
}

export type GroupKey = keyof MyClaimsList["groups"];

export const GROUP_TITLES: Record<GroupKey, string> = { todo: "할 일 있음", active: "진행 중", done: "끝난 청구" };
const GROUP_ORDER: GroupKey[] = ["todo", "active", "done"];

/** Groups to show, in order; empty groups (and their titles) are left out. */
export function visibleGroups(list: MyClaimsList): { key: GroupKey; title: string; items: MyClaimItem[] }[] {
  return GROUP_ORDER.filter((k) => list.groups[k].length > 0).map((k) => ({ key: k, title: GROUP_TITLES[k], items: list.groups[k] }));
}

export const listIsEmpty = (list: MyClaimsList) => GROUP_ORDER.every((k) => list.groups[k].length === 0);

export function findItem(list: MyClaimsList | null, claimId: string | null): MyClaimItem | null {
  if (!list || !claimId) return null;
  for (const k of GROUP_ORDER) {
    const hit = list.groups[k].find((i) => i.claimId === claimId);
    if (hit) return hit;
  }
  return null;
}

/** Milliseconds until `expiresAt`, never negative. */
export const msLeft = (expiresAt: number, nowMs = Date.now()) => Math.max(0, expiresAt - nowMs);
export const isExpired = (expiresAt: number | null | undefined, nowMs = Date.now()) => expiresAt != null && expiresAt <= nowMs;

/** "12월 1일" in church time (America/Los_Angeles). */
export function shortDate(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", month: "numeric", day: "numeric" }).formatToParts(new Date(ms));
  const m = parts.find((p) => p.type === "month")?.value ?? "";
  const d = parts.find((p) => p.type === "day")?.value ?? "";
  return `${m}월 ${d}일`;
}

/** Second line of a list row: "예배위원회 · 12월 1일" (+ " · 2회차"). */
export function rowSub(i: MyClaimItem): string {
  return [i.committeeName, shortDate(i.submittedAt), i.round > 1 ? `${i.round}회차` : ""].filter(Boolean).join(" · ");
}

/**
 * Screen-reader label for <Steps>. Worded so it never repeats the badge text (e.g. "부장 승인 대기"): the badge
 * stays the only element with the status name.
 */
export function stepsLabel(status: ClaimStatus): string | null {
  const i = stepIndexForStatus(status);
  if (i == null) return null;
  if (i <= 2) return `${STEP_NAMES[i]} 승인을 기다리는 중`;
  if (status === "check_pending") return "수표를 준비하는 중";
  if (status === "check_sent") return "수표를 보냈어요. 디파짓을 기다리는 중";
  return CLAIM_STATUS_LABEL[status];
}

/**
 * Request sequence numbers (10.3 화면 쪽): each request takes a number; only the latest one may update the screen,
 * and `invalidate()` (leaving the screen, expiry) drops everything still in flight.
 */
export function createSeq() {
  let n = 0;
  return {
    next: () => ++n,
    isCurrent: (k: number) => k === n,
    invalidate: () => void ++n,
  };
}
