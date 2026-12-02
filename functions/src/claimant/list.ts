// 내 청구 목록 (design 8.1, 10.3 listMyClaims, 1.16 Q49, 26~28차 리뷰).
// A lookup draft whose email was verified by CODE (never a remembered device) within the last 30 minutes lists that
// email's claims in three groups, 50 rows in all, each row carrying a list-origin view token that expires with the list.
// Nothing about claims is read before the draft checks pass. No audit record; logs carry only an HMAC of the key + counts.
import { z } from "zod";
import { FieldPath, type Query } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import type { ClaimStatus } from "../shared/constants";
import type { Claim } from "../shared/types";
import { db, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { precondition } from "../lib/errors";
import { clientIp } from "../lib/session";
import { hitLimits } from "../lib/rateLimit";
import { hmacHex } from "../lib/links";
import { draftIdSchema, emailKeyOf, loadDraft } from "./drafts";
import type { DraftDoc } from "./types";
import { closedWindowStartMs, mintListViewToken } from "./tokens";

/** Rows in one list response, all groups together. */
export const LIST_MAX = 50;
/** The list (and every token it hands out) lives this long from the code verification. */
export const LIST_WINDOW_MS = 30 * 60_000;

export const TODO_STATUSES: ClaimStatus[] = ["rejected", "check_sent"];
export const ACTIVE_STATUSES: ClaimStatus[] = ["dept_review", "chair_review", "finance_review", "check_pending"];
export const DONE_STATUSES: ClaimStatus[] = ["deposited", "cancelled"];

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
  expiresAt: number;
  more: boolean;
  groups: { todo: MyClaimItem[]; active: MyClaimItem[]; done: MyClaimItem[] };
}

/**
 * The list's conditions (10.3 확인 조건): an open lookup draft verified by code, 0 <= now - emailVerifiedAt < 30 min.
 * Returns the verified email key and the list expiry (ms). Throws before any claim is read.
 */
export function listAccess(d: DraftDoc, nowMs = Date.now()): { emailKey: string; expiresAt: number } {
  if (d.status !== "open") precondition("draft_expired");
  if (d.emailVerifiedBy !== "code" || !d.emailVerifiedAt || !d.email) precondition("email_not_verified");
  const emailKey = emailKeyOf(d.email);
  if (!emailKey || (d.emailKey && d.emailKey !== emailKey)) precondition("email_not_verified");
  const verifiedMs = d.emailVerifiedAt.toMillis();
  const age = nowMs - verifiedMs;
  if (age < 0 || age >= LIST_WINDOW_MS) precondition("lookup_expired");
  const expiresAt = Math.min(verifiedMs + LIST_WINDOW_MS, d.expiresAt.toMillis());
  if (expiresAt <= nowMs) precondition("lookup_expired");
  return { emailKey, expiresAt };
}

/** The three group queries (each needs a composite index: claimantEmailKey, status, submittedAt|closedAt desc). */
export function groupQueries(emailKey: string, nowMs: number): { todo: Query; active: Query; done: Query } {
  const mine = db.collection("claims").where("claimantEmailKey", "==", emailKey);
  const bySubmitted = (statuses: ClaimStatus[]) =>
    mine.where("status", "in", statuses).orderBy("submittedAt", "desc").orderBy(FieldPath.documentId(), "desc");
  return {
    todo: bySubmitted(TODO_STATUSES),
    active: bySubmitted(ACTIVE_STATUSES),
    done: mine
      .where("status", "in", DONE_STATUSES)
      .where("closedAt", ">=", Timestamp.fromMillis(closedWindowStartMs(nowMs)))
      .orderBy("closedAt", "desc")
      .orderBy(FieldPath.documentId(), "desc"),
  };
}

export const listMyClaimsDef = defineCallable({ schema: z.object({ draftId: draftIdSchema }) }, async ({ draftId }, req) => {
  const { uid, draft } = await loadDraft(req, draftId, ["lookup"]);
  const nowMs = Date.now();
  const { emailKey, expiresAt } = listAccess(draft, nowMs);
  // Counted separately from the code-send and requestClaimLinks limits (10.3 제한·기록).
  await hitLimits([
    { key: `listMyClaims:email:${emailKey}`, max: 20, windowSeconds: 3600 },
    { key: `listMyClaims:ip:${clientIp(req)}`, max: 20, windowSeconds: 3600 },
    { key: `listMyClaims:uid:${uid}`, max: 20, windowSeconds: 3600 },
  ]);

  const q = groupQueries(emailKey, nowMs);
  const groups: MyClaimsList["groups"] = { todo: [], active: [], done: [] };
  let filled = 0;
  let more = false;
  // Fill todo -> active -> done up to 50 in all; read one extra row to learn whether anything is left over.
  for (const name of ["todo", "active", "done"] as const) {
    const room = LIST_MAX - filled;
    if (room <= 0) {
      if (!more && !(await q[name].limit(1).get()).empty) more = true;
      continue;
    }
    const snap = await q[name].limit(room + 1).get();
    if (snap.size > room) more = true;
    for (const s of snap.docs.slice(0, room)) {
      const c = s.data() as Claim;
      groups[name].push({
        claimId: s.id,
        claimNo: c.claimNo,
        submittedAt: c.submittedAt.toMillis(),
        committeeName: c.committeeName,
        departmentName: c.departmentName,
        totalCents: c.totalCents,
        status: c.status,
        round: c.round,
        token: mintListViewToken(s.id, c, expiresAt),
      });
    }
    filled += groups[name].length;
  }
  logger.info("listMyClaims", {
    who: hmacHex("list-log", emailKey).slice(0, 16),
    todo: groups.todo.length,
    active: groups.active.length,
    done: groups.done.length,
    more,
  });
  return { expiresAt, more, groups } satisfies MyClaimsList;
});

// ---- Migration (run before deploying 1.16; scripts/backfill-claim-dates.ts) ----

export interface ClaimDatesBackfillResult {
  scanned: number;
  submittedAtFilled: number;
  closedAtFilled: number;
  /** Claims with neither submittedAt nor firstSubmittedAt (cannot be listed; reported for a manual look). */
  noSubmitTime: string[];
  /** Claims changed by someone else between the read and the write (re-run to pick them up). */
  conflicts: string[];
  lastId: string | null;
  dryRun: boolean;
}

/**
 * The time a finished claim reached its current status: the latest event whose toStatus is that status, else the
 * latest status-changing event, else cancelled.at, else updatedAt.
 */
async function lastStatusChangeAt(claimId: string, c: Claim): Promise<Claim["updatedAt"]> {
  const evs = await db.collection(`claims/${claimId}/events`).orderBy("at", "desc").limit(50).get();
  const rows = evs.docs.map((s) => s.data() as { toStatus?: string | null; at?: Claim["updatedAt"] });
  const hit = rows.find((e) => e.toStatus === c.status && e.at) ?? rows.find((e) => e.toStatus && e.at);
  return hit?.at ?? (c.status === "cancelled" ? c.cancelled?.at : null) ?? c.updatedAt;
}

/**
 * Fill what the list queries need (10.3 조회): submittedAt from firstSubmittedAt when missing, and closedAt for
 * deposited/cancelled claims without one. Idempotent (claims already filled are skipped); each write is guarded by
 * the claim's update time so a concurrent change is reported as a conflict instead of being overwritten.
 */
export async function backfillClaimDates(
  opts: { dryRun?: boolean; startAfter?: string; maxClaims?: number; log?: (s: string) => void } = {},
): Promise<ClaimDatesBackfillResult> {
  const r: ClaimDatesBackfillResult = { scanned: 0, submittedAtFilled: 0, closedAtFilled: 0, noSubmitTime: [], conflicts: [], lastId: null, dryRun: !!opts.dryRun };
  let after = opts.startAfter ?? null;
  const max = opts.maxClaims ?? Infinity;
  while (r.scanned < max) {
    let q = db.collection("claims").orderBy(FieldPath.documentId()).limit(Math.min(300, max - r.scanned));
    if (after) q = q.startAfter(after);
    const page = await q.get();
    if (page.empty) break;
    for (const s of page.docs) {
      r.scanned++;
      r.lastId = after = s.id;
      const c = s.data() as Claim;
      const patch: Record<string, Claim["updatedAt"]> = {};
      if (!c.submittedAt) {
        if (c.firstSubmittedAt) patch.submittedAt = c.firstSubmittedAt;
        else r.noSubmitTime.push(s.id);
      }
      if (DONE_STATUSES.includes(c.status) && !c.closedAt) patch.closedAt = await lastStatusChangeAt(s.id, c);
      if (!Object.keys(patch).length) continue;
      opts.log?.(`${s.id}: ${Object.keys(patch).join(", ")}`);
      if (!opts.dryRun) {
        try {
          await s.ref.update(patch, { lastUpdateTime: s.updateTime });
        } catch {
          r.conflicts.push(s.id);
          continue;
        }
      }
      if (patch.submittedAt) r.submittedAtFilled++;
      if (patch.closedAt) r.closedAtFilled++;
    }
  }
  return r;
}
