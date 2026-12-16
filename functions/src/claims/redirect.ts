// Leader redirect (design.md 6.3, 6.7 "리다이렉트 이동", 11) and 1.19 temporary delegation (9.14.1, 9.14.10 F).
//
// setLeaderRedirect validates everything in one transaction and bumps redirectVersion. A redirect may be set on any
// department of the committee: kind "vacancy" when the leader account is not active (6.3), "delegation" when it is
// (임시 위임, 9.14.1). Optional 끝나는 날 (endsOn, Pacific date ≤ 90 days ahead): new submissions compare endsAt
// (00:00 PT of the next day) directly, so an expired redirect never routes even if the daily job is late.
//
// Claims already waiting on the original leader account are moved (when "대기 중인 건도 넘기기" is on) by a worker
// (redirectMoves/{deptCode}_{version} + trigger), one transaction per claim, stopping as soon as the redirect changes.
// When it is off, the claims stay on the original account as "처리 대기 (위임 중)": the original holder cannot
// approve/reject them while the redirect is in effect (claims/approve.ts assertNotDelegatedAway), until the redirect
// ends or an admin reassigns the claim.
//
// Release (chair/admin, 끝나는 날 job, target no longer processable): one transaction clears the redirect and bumps
// redirectVersion; with "넘어간 대기 건 되돌리기" a return worker (redirectReturns/{deptCode}_{releaseVersion}) moves
// claims that went to the target through THIS redirect and are still at dept_review back to the original account,
// one transaction per claim (9.14.10 F conditions). Registration completion releases any redirect without return
// (prepareRedirectAutoReleaseTx, called by the accounts module).
//
// Redirect history (6.3 관리자는 리다이렉트 이력(기간·이동 건수·설정 위원장)을 본다): one document per redirect
// period, redirectHistory/{deptCode}_{redirectVersion}, created when a redirect is set, closed when it is
// changed/cleared. movedCount / routedCount / returnedCount count claims moved, routed at submit, and returned.
import { z } from "zod";
import type { QueryDocumentSnapshot, Transaction } from "firebase-admin/firestore";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { logger } from "firebase-functions/v2";
import { REGION } from "../shared/constants";
import type { Committee, Department, LeaderRedirect, MailRecipient, UserAccount } from "../shared/types";
import { isValidReason } from "../shared/claimRules";
import { addDays, isValidDateString, pacificDate, pacificWallClockMs, redirectEndsAtMs } from "../shared/time";
import { intentMatches, intentOf, newIntent, QUEUE, scheduleIntent, type Intent } from "../lib/tasks";
import { RUNTIME_SA, MAIL_SEND_SA } from "../lib/serviceAccounts";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { actorOf, recheckStaffInTx, requireStaff } from "../lib/session";
import { denied, invalid, notFound, precondition } from "../lib/errors";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { readProcessable, readProcessableTx } from "../accounts/processable";
import { committeeOfScope } from "../accounts/model";
import {
  accountRecipient,
  claimRef,
  incOpen,
  isActiveUser,
  millis,
  newAssignee,
  nextAssignmentVersion,
  orgIsActive,
  union,
  userRef,
  writeEvent,
  type ClaimDoc,
} from "./common";

/** The department's redirect as stored (LeaderRedirect + the 9.14.1 "move waiting claims" choice). */
export type RedirectDoc = LeaderRedirect & { moveExisting?: boolean };

export interface RedirectMove {
  deptCode: string;
  departmentName: string;
  fromAccountId: string;
  toAccountId: string;
  toDeptCode: string;
  redirectVersion: number;
  status: "pending" | "running" | "done" | "superseded";
  moved: number;
  createdAt: unknown;
  setBy: { accountId: string; authUid: string };
  /** 7.5.1 D: last claim id handled (resume point) and the redirect_resume intent. */
  cursor?: string | null;
  intentGen?: number;
  intent?: Intent | null;
}

/** 9.14.10 F 되돌리기: one per release with return. Id = `${deptCode}_${releaseVersion}` (the release op id). */
export interface RedirectReturn {
  deptCode: string;
  departmentName: string;
  /** The redirect target (claims are taken from it). */
  fromAccountId: string;
  /** The department's leader account (claims go back to it). */
  toAccountId: string;
  /** redirectVersion of the released redirect (= the redirect id; claims carry it in assignee.redirectedFrom). */
  redirectVersion: number;
  /** redirectVersion right after the release; a later redirect bumps it again and stops the return. */
  releaseVersion: number;
  endKind: RedirectEndKind;
  status: "pending" | "running" | "done" | "superseded";
  returned: number;
  /** Claims left with the target because the original account was not processable. */
  keptOriginalUnavailable: number;
  createdAt: unknown;
  cursor?: string | null;
  intentGen?: number;
  intent?: Intent | null;
}

const deptRef = (code: string) => db.doc(`departments/${code}`);
/** Service accounts that enqueue tasks (and mint their OIDC tokens): invoker on the task functions. */
const TASK_INVOKERS = [RUNTIME_SA, MAIL_SEND_SA].filter((x): x is string => !!x);
export const redirectMoveId = (deptCode: string, version: number) => `${deptCode}_${version}`;
export const redirectReturnId = (deptCode: string, releaseVersion: number) => `${deptCode}_${releaseVersion}`;

/** Max days ahead for 끝나는 날 (9.14.1). */
export const REDIRECT_MAX_DAYS = 90;

/** End instant (ms) of a redirect: stored endsAt, else derived from endsOn; null = no end. */
export function redirectEndsAt(r: Pick<LeaderRedirect, "endsAt" | "endsOn"> | null | undefined): number | null {
  if (!r) return null;
  const stored = millis(r.endsAt as { toMillis(): number } | null | undefined);
  if (stored !== null) return stored;
  return r.endsOn ? redirectEndsAtMs(r.endsOn) : null;
}

/** The redirect routes claims right now (exists and its 끝나는 날 has not passed, 9.14.10 F). */
export function redirectInEffect(r: LeaderRedirect | null | undefined, nowMs = Date.now()): r is LeaderRedirect {
  if (!r || !r.toId) return false;
  const end = redirectEndsAt(r);
  return end === null || nowMs < end;
}

export const redirectKindOf = (r: Pick<LeaderRedirect, "kind"> | null | undefined) => r?.kind ?? "vacancy";

// ---------- redirect history ----------

export type RedirectEndKind = "changed" | "cleared" | "auto_cleared" | "expired" | "target_unavailable";

export interface RedirectHistory {
  deptCode: string;
  departmentName: string;
  committeeCode: string;
  toDeptCode: string;
  toDeptName: string | null;
  toId: string;
  reason: string;
  kind?: "vacancy" | "delegation";
  endsOn?: string | null;
  moveExisting?: boolean;
  setBy: { accountId: string; authUid: string; holderName?: string | null };
  setAt: unknown;
  redirectVersion: number;
  endedAt: unknown | null;
  endKind: RedirectEndKind | null;
  endedBy: { accountId: string; holderName: string | null } | "system" | null;
  endReason: string | null;
  /** Release with "넘어간 대기 건 되돌리기". */
  returnMoved?: boolean;
  /** Waiting claims moved to the target by the move worker. */
  movedCount: number;
  /** Claims assigned through this redirect at submit/resubmit time. */
  routedCount: number;
  /** Claims returned to the original account on release. */
  returnedCount?: number;
}

export const redirectHistoryRef = (deptCode: string, version: number) => db.doc(`redirectHistory/${redirectMoveId(deptCode, version)}`);

/**
 * Fields known from the department document for its CURRENT redirect. Written with merge so that a period
 * that began before redirectHistory existed still gets a complete record (no read needed).
 */
function historyBase(dept: Department): Partial<RedirectHistory> {
  const r = dept.redirect!;
  return {
    deptCode: dept.code,
    departmentName: dept.name,
    committeeCode: dept.committeeCode,
    toDeptCode: r.toDeptCode,
    toId: r.toId,
    reason: r.reason ?? "",
    kind: redirectKindOf(r),
    endsOn: r.endsOn ?? null,
    setBy: r.setBy,
    setAt: r.setAt ?? null,
    redirectVersion: dept.redirectVersion ?? 0,
  };
}

/**
 * Close the history record of the department's current redirect (write only; call after all reads).
 * Used for change/clear/expiry and by the accounts module for the auto-clear on leader registration.
 */
export function closeRedirectHistory(
  tx: Transaction,
  dept: Department,
  end: { kind: RedirectEndKind; by: { accountId: string; holderName: string | null } | "system"; reason?: string | null; returnMoved?: boolean },
): void {
  if (!dept.redirect) return;
  tx.set(
    redirectHistoryRef(dept.code, dept.redirectVersion ?? 0),
    {
      ...historyBase(dept),
      endedAt: Timestamp.now(),
      endKind: end.kind,
      endedBy: end.by,
      endReason: end.reason ?? null,
      returnMoved: end.returnMoved ?? false,
    },
    { merge: true },
  );
}

/** Count one claim assigned through the department's current redirect (write only). */
export function countRedirected(tx: Transaction, dept: Department, field: "movedCount" | "routedCount"): void {
  if (!dept.redirect) return;
  tx.set(redirectHistoryRef(dept.code, dept.redirectVersion ?? 0), { ...historyBase(dept), [field]: FieldValue.increment(1) }, { merge: true });
}

// ---------- release (shared by the callable, the expiry job, the target-unavailable sweep, registration) ----------

export type ReleaseBy = { accountId: string; authUid: string; holderName: string | null } | "system";

interface ReleaseReads {
  dept: Department & { redirect: RedirectDoc };
  leader: UserAccount | undefined;
  leaderProcessable: boolean;
  target: UserAccount | undefined;
  targetDeptName: string;
  chair: UserAccount | undefined;
}

/** Reads for a release (call before any write). Returns null when the department has no redirect. */
export async function readReleaseTx(tx: Transaction, dept: Department | undefined): Promise<ReleaseReads | null> {
  if (!dept?.redirect) return null;
  const r = dept.redirect;
  const [leaderCheck, targetSnap, tdSnap, cSnap] = await Promise.all([
    dept.leaderId ? readProcessableTx(tx, dept.leaderId) : Promise.resolve(null),
    tx.get(userRef(r.toId)),
    tx.get(deptRef(r.toDeptCode)),
    tx.get(db.doc(`committees/${dept.committeeCode}`)),
  ]);
  const committee = cSnap.data() as Committee | undefined;
  const chair = committee?.chairId ? ((await tx.get(userRef(committee.chairId))).data() as UserAccount | undefined) : undefined;
  return {
    dept: dept as ReleaseReads["dept"],
    leader: leaderCheck?.user ?? undefined,
    leaderProcessable: !!leaderCheck?.processable,
    target: targetSnap.data() as UserAccount | undefined,
    targetDeptName: ((tdSnap.data() as Department | undefined)?.name ?? r.toDeptCode) as string,
    chair,
  };
}

/**
 * Writes of a release: clears the redirect, bumps redirectVersion, closes the history period, optionally creates the
 * return op, audits and mails (target + original holder for a delegation, cc chair). Returns the new version.
 */
export function applyRelease(
  tx: Transaction,
  x: ReleaseReads,
  opts: { endKind: RedirectEndKind; by: ReleaseBy; reason?: string | null; returnMoved: boolean; notBeforeMs?: number | null },
): { redirectVersion: number; returnId: string | null } {
  const dept = x.dept;
  const r = dept.redirect;
  const version = (dept.redirectVersion ?? 0) + 1;
  const byHistory = opts.by === "system" ? "system" : { accountId: opts.by.accountId, holderName: opts.by.holderName };
  closeRedirectHistory(tx, dept, { kind: opts.endKind, by: byHistory, reason: opts.reason ?? null, returnMoved: opts.returnMoved });
  tx.update(deptRef(dept.code), {
    redirect: null,
    redirectVersion: version,
    updatedAt: FieldValue.serverTimestamp(),
    updatedBy: opts.by === "system" ? "system" : opts.by.accountId,
  });
  let returnId: string | null = null;
  if (opts.returnMoved && dept.leaderId && dept.leaderId !== r.toId) {
    returnId = redirectReturnId(dept.code, version);
    const ret: RedirectReturn = {
      deptCode: dept.code,
      departmentName: dept.name,
      fromAccountId: r.toId,
      toAccountId: dept.leaderId,
      redirectVersion: dept.redirectVersion ?? 0,
      releaseVersion: version,
      endKind: opts.endKind,
      status: "pending",
      returned: 0,
      keptOriginalUnavailable: 0,
      createdAt: FieldValue.serverTimestamp(),
      cursor: null,
      // 7.5.1 A: safety-net intent written with the op; cleared when the op finishes (the trigger normally does it).
      ...newIntent(0, "redirect_resume", Date.now() + RESUME_DELAY_MS),
    };
    tx.set(db.doc(`redirectReturns/${returnId}`), ret);
  }
  writeAudit(tx, {
    action: opts.endKind === "cleared" ? "redirect.clear" : `redirect.${opts.endKind}`,
    actor: opts.by === "system" ? "system" : { accountId: opts.by.accountId, authUid: opts.by.authUid },
    target: `departments/${dept.code}`,
    reason: opts.reason ?? null,
    details: {
      toDeptCode: r.toDeptCode,
      toId: r.toId,
      kind: redirectKindOf(r),
      endsOn: r.endsOn ?? null,
      redirectVersion: version,
      returnMoved: opts.returnMoved,
      ...(opts.by !== "system" ? { holderName: opts.by.holderName } : {}),
    },
  });
  const to: MailRecipient[] = [];
  if (isActiveUser(x.target)) to.push(accountRecipient(x.target));
  if (redirectKindOf(r) === "delegation" && isActiveUser(x.leader)) to.push(accountRecipient(x.leader));
  const cc: MailRecipient[] = isActiveUser(x.chair) ? [accountRecipient(x.chair)] : [];
  if (to.length || cc.length) {
    enqueueMail(tx, {
      type: "redirect_changed",
      to: to.length ? to : cc,
      cc: to.length ? cc : [],
      data: {
        departmentName: dept.name,
        targetDepartmentName: x.targetDeptName,
        action: opts.endKind,
        kind: redirectKindOf(r),
        endsOn: r.endsOn ?? null,
        returnMoved: opts.returnMoved,
        reason: opts.reason ?? null,
      },
      // 7.5.1 D: an expiry released at midnight is announced at 08:00 PT (the permission change is immediate).
      notBefore: opts.notBeforeMs ?? null,
    });
  }
  // 9.14.10 F: the target can no longer process and the original cannot either → chair/admins must act.
  if (opts.endKind === "target_unavailable" && !x.leaderProcessable) {
    enqueueMail(tx, {
      type: "redirect_target_unavailable",
      to: isActiveUser(x.chair) ? [accountRecipient(x.chair)] : [{ kind: "admins" }],
      cc: [{ kind: "admins" }],
      data: { departmentName: dept.name, deptCode: dept.code, targetDepartmentName: x.targetDeptName },
    });
  }
  return { redirectVersion: version, returnId };
}

/**
 * Registration completion (9.14.1 풀림, 6.3/Q16): releases ANY redirect (vacancy or delegation) on the department led
 * by `accountId`, without returning claims (moved claims stay with the target). For the accounts module.
 * Pattern: prepare (reads only) → apply() (writes only). apply() is a no-op when there is nothing to release.
 */
export async function prepareRedirectAutoReleaseTx(tx: Transaction, accountId: string): Promise<{ released: boolean; apply(): void }> {
  const u = (await tx.get(userRef(accountId))).data() as UserAccount | undefined;
  if (!u || u.accountType !== "dept" || !u.scopeCode) return { released: false, apply() {} };
  const dept = (await tx.get(deptRef(u.scopeCode))).data() as Department | undefined;
  if (!dept?.redirect || dept.leaderId !== accountId) return { released: false, apply() {} };
  const x = await readReleaseTx(tx, dept);
  if (!x) return { released: false, apply() {} };
  return {
    released: true,
    apply() {
      applyRelease(tx, x, { endKind: "auto_cleared", by: "system", returnMoved: false });
    },
  };
}

// ---------- setLeaderRedirect (set / change / release) ----------

function checkEndsOn(endsOn: string, nowMs: number) {
  const today = pacificDate(new Date(nowMs));
  if (!isValidDateString(endsOn) || endsOn < today || endsOn > addDays(today, REDIRECT_MAX_DAYS)) {
    invalid("invalid_ends_on", `끝나는 날은 오늘부터 ${REDIRECT_MAX_DAYS}일 안이어야 합니다.`);
  }
}

export const setLeaderRedirectDef = defineCallable(
  {
    schema: z.object({
      deptCode: z.string().min(1).max(20),
      /** null releases the redirect. */
      toDeptCode: z.string().min(1).max(20).nullable(),
      reason: z.string().max(400).default(""),
      /** 끝나는 날 (Pacific date, inclusive, ≤ 90 days ahead); null/missing = until released. */
      endsOn: z.string().max(10).nullable().optional(),
      /** 대기 중인 건도 넘기기 (default on). */
      moveExisting: z.boolean().default(true),
      /** Release only: 넘어간 대기 건 되돌리기 (default on). */
      returnMoved: z.boolean().default(true),
    }),
  },
  async (data, req) => {
    const reason = data.reason.trim();
    if (data.toDeptCode && !isValidReason(reason)) invalid("reason_too_short", "사유를 5자 이상 적어 주세요.");
    if (reason.length > 200) invalid("reason_too_long");
    const nowMs = Date.now();
    if (data.toDeptCode && data.endsOn) checkEndsOn(data.endsOn, nowMs);
    const s = await requireStaff(req, { types: ["chair", "admin"] });

    const out = await db.runTransaction(async (tx) => {
      const dSnap = await tx.get(deptRef(data.deptCode));
      const dept = dSnap.data() as Department | undefined;
      if (!dept) notFound("department_not_found");
      const cSnap = await tx.get(db.doc(`committees/${dept.committeeCode}`));
      const committee = cSnap.data() as Committee | undefined;
      const me = await recheckStaffInTx(tx, s);
      if (s.accountType === "chair" && (s.scopeCode !== dept.committeeCode || committee?.chairId !== s.accountId)) {
        denied("not_committee_chair");
      }
      if (!dept.leaderId) precondition("no_leader_account");
      const holderName = actorOf(s, me).holderName ?? null;

      if (data.toDeptCode === null) {
        // ---- release ----
        if (!dept.redirect) precondition("no_redirect", "설정된 리다이렉트가 없습니다.");
        const x = (await readReleaseTx(tx, dept))!;
        const r = applyRelease(tx, x, {
          endKind: "cleared",
          by: { accountId: s.accountId, authUid: s.uid, holderName },
          reason: reason || null,
          returnMoved: data.returnMoved,
        });
        return { redirectVersion: r.redirectVersion, moveId: null as string | null, returnId: r.returnId };
      }

      // ---- set / change (all checks of 6.3 / 9.14.1 in this transaction) ----
      if (data.toDeptCode === dept.code) precondition("redirect_self", "자기 부서로는 리다이렉트할 수 없습니다.");
      const tdSnap = await tx.get(deptRef(data.toDeptCode));
      const td = tdSnap.data() as Department | undefined;
      if (!td) notFound("department_not_found");
      if (td.committeeCode !== dept.committeeCode) precondition("redirect_other_committee", "같은 위원회의 부서만 고를 수 있습니다.");
      if (!orgIsActive(td) || !td.leaderId) precondition("target_not_active", "대상 부서의 부장 계정이 사용 중이 아닙니다.");
      if (td.leaderId === dept.leaderId) precondition("redirect_self");
      const [leaderSnap, targetCheck, chainSnap] = await Promise.all([
        tx.get(userRef(dept.leaderId)),
        readProcessableTx(tx, td.leaderId),
        tx.get(db.collection("departments").where("redirect.toId", "==", dept.leaderId).limit(5)),
      ]);
      const chairUser = committee?.chairId ? ((await tx.get(userRef(committee.chairId))).data() as UserAccount | undefined) : undefined;
      const leader = leaderSnap.data() as UserAccount | undefined;
      const tu = targetCheck.user ?? undefined;
      // 9.14.10 C: the target must be able to process right now (active, linked login, no forced password change).
      if (!targetCheck.processable || !tu) precondition("target_not_active", "대상 부서의 부장 계정이 지금 처리할 수 없는 상태입니다.");
      if (td.redirect) precondition("target_redirected", "대상 부서가 다른 곳으로 리다이렉트되어 있습니다.");
      if (chainSnap.docs.some((d) => d.id !== dept.code)) {
        precondition("leader_is_redirect_target", "이 부서의 부장 계정이 다른 부서의 리다이렉트 대상입니다.");
      }

      const version = (dept.redirectVersion ?? 0) + 1;
      const kind: "vacancy" | "delegation" = isActiveUser(leader) ? "delegation" : "vacancy";
      const endsOn = data.endsOn || null;
      const endsAtMs = redirectEndsAtMs(endsOn);
      const redirect: RedirectDoc = {
        toDeptCode: td.code,
        toId: td.leaderId,
        reason,
        setBy: { accountId: s.accountId, authUid: s.uid },
        setAt: Timestamp.now(),
        kind,
        endsOn,
        endsAt: endsAtMs === null ? null : Timestamp.fromMillis(endsAtMs),
        moveExisting: data.moveExisting,
      };
      if (dept.redirect) closeRedirectHistory(tx, dept, { kind: "changed", by: { accountId: s.accountId, holderName }, reason });
      const history: RedirectHistory = {
        deptCode: dept.code,
        departmentName: dept.name,
        committeeCode: dept.committeeCode,
        toDeptCode: td.code,
        toDeptName: td.name,
        toId: td.leaderId,
        reason,
        kind,
        endsOn,
        moveExisting: data.moveExisting,
        setBy: { ...redirect.setBy, holderName },
        setAt: redirect.setAt,
        redirectVersion: version,
        endedAt: null,
        endKind: null,
        endedBy: null,
        endReason: null,
        movedCount: 0,
        routedCount: 0,
        returnedCount: 0,
      };
      tx.set(redirectHistoryRef(dept.code, version), history);
      tx.update(deptRef(dept.code), {
        redirect,
        redirectVersion: version,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: s.accountId,
      });
      let moveId: string | null = null;
      if (data.moveExisting) {
        moveId = redirectMoveId(dept.code, version);
        const move: RedirectMove = {
          deptCode: dept.code,
          departmentName: dept.name,
          fromAccountId: dept.leaderId,
          toAccountId: td.leaderId,
          toDeptCode: td.code,
          redirectVersion: version,
          status: "pending",
          moved: 0,
          createdAt: FieldValue.serverTimestamp(),
          setBy: { accountId: s.accountId, authUid: s.uid },
          cursor: null,
          ...newIntent(0, "redirect_resume", Date.now() + RESUME_DELAY_MS),
        };
        tx.create(db.doc(`redirectMoves/${moveId}`), move);
      }
      writeAudit(tx, {
        action: dept.redirect ? "redirect.change" : "redirect.set",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `departments/${dept.code}`,
        reason,
        details: {
          toDeptCode: td.code,
          toId: td.leaderId,
          kind,
          endsOn,
          moveExisting: data.moveExisting,
          previous: dept.redirect ? { toDeptCode: dept.redirect.toDeptCode, toId: dept.redirect.toId } : null,
          redirectVersion: version,
          holderName,
        },
      });
      const mailData = { departmentName: dept.name, targetDepartmentName: td.name, action: "set", reason, kind, endsOn, moveExisting: data.moveExisting };
      enqueueMail(tx, {
        type: "redirect_changed",
        to: [accountRecipient(tu)],
        cc: isActiveUser(chairUser) ? [accountRecipient(chairUser)] : [],
        data: mailData,
      });
      // 9.14.1: the original holder (active) is told the chair handed the department's approvals to the target.
      if (kind === "delegation" && leader) {
        enqueueMail(tx, { type: "redirect_delegated", to: [accountRecipient(leader)], data: mailData });
      }
      return { redirectVersion: version, moveId, returnId: null as string | null };
    });
    // After the commit (7.5.1 A): enqueue the safety-net resume task of the op this change created.
    if (out.moveId) await scheduleRedirectOp("redirectMoves", out.moveId);
    if (out.returnId) await scheduleRedirectOp("redirectReturns", out.returnId);
    return out;
  },
);

// ---------------------------------------------------------------------------------------------------------
// Workers: move waiting claims to the target (6.3) / return them on release (9.14.1, 9.14.10 F).
// One driver for both (7.5, 7.5.1 D): pages through the claims assigned to the op's `fromAccountId`, one transaction
// per claim, saving the resume point (cursor) and counts after every page. When it cannot finish (time budget,
// error), it writes a redirect_resume intent 5 minutes later in a transaction and enqueues it after the commit
// (redirectMoves queue, id `{opId}-redirect_resume-{gen}`), bound to the op id + its redirectVersion.

const MOVE_PAGE = 50;
/** Resume a move/return this long after it was interrupted (7.5). */
export const RESUME_DELAY_MS = 5 * 60_000;
/** Work budget of one run (functions time out at 540 s). */
export const REDIRECT_RUN_BUDGET_MS = 480_000;

export type OpCollection = "redirectMoves" | "redirectReturns";
export type OpRunStatus = RedirectMove["status"] | "interrupted" | "stale";

export interface OpRunOpts {
  /** Stop (and schedule a resume) once this instant passes. Default: now + 480 s. */
  deadlineMs?: number;
  /** Stop after this many claims (tests, batching). */
  maxClaims?: number;
  /** Called by a redirect_resume executor: run only while the op still carries this intent gen. */
  intentGen?: number;
}

type OpDoc = (RedirectMove | RedirectReturn) & { fromAccountId: string; redirectVersion: number };

/** Enqueue the op's current intent (if any) after a commit. */
export async function scheduleRedirectOp(col: OpCollection, id: string): Promise<void> {
  const ref = db.doc(`${col}/${id}`);
  const d = (await ref.get()).data();
  const i = intentOf(d);
  if (i) await scheduleIntent(ref, QUEUE.redirect, i, { redirectVersion: d!.redirectVersion ?? null });
}

/** Write a resume intent (5 min) on an unfinished op, then enqueue it. */
async function interruptOp(col: OpCollection, id: string, why: string): Promise<void> {
  const ref = db.doc(`${col}/${id}`);
  const intent = await db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data() as OpDoc | undefined;
    if (!cur || cur.status === "done" || cur.status === "superseded") return null;
    const ni = newIntent(cur.intentGen, "redirect_resume", Date.now() + RESUME_DELAY_MS);
    tx.update(ref, { ...ni, interruptedAt: FieldValue.serverTimestamp(), interruptReason: why.slice(0, 200) });
    return { intent: ni.intent, redirectVersion: cur.redirectVersion };
  });
  if (intent) await scheduleIntent(ref, QUEUE.redirect, intent.intent, { redirectVersion: intent.redirectVersion });
}

async function driveOp<R extends string>(
  col: OpCollection,
  id: string,
  opts: OpRunOpts,
  perClaim: (doc: QueryDocumentSnapshot, op: OpDoc) => Promise<R | "superseded">,
  fields: Partial<Record<R, string>>,
): Promise<{ status: OpRunStatus; counts: Partial<Record<R, number>> }> {
  const ref = db.doc(`${col}/${id}`);
  const op = (await ref.get()).data() as OpDoc | undefined;
  const counts: Partial<Record<R, number>> = {};
  if (!op || op.status === "done" || op.status === "superseded") return { status: op?.status ?? "done", counts };
  if (opts.intentGen !== undefined && !intentMatches(op, "redirect_resume", opts.intentGen)) return { status: "stale", counts };
  await ref.update({ status: "running" });
  const deadline = opts.deadlineMs ?? Date.now() + REDIRECT_RUN_BUDGET_MS;
  let cursor: string | null = op.cursor ?? null;
  let processed = 0;

  const flush = async (page: Partial<Record<R, number>>, extra: Record<string, unknown> = {}) => {
    const upd: Record<string, unknown> = { cursor, ...extra };
    for (const [k, f] of Object.entries(fields) as [R, string][]) if (page[k]) upd[f] = FieldValue.increment(page[k]!);
    await ref.update(upd);
  };

  try {
    for (;;) {
      let q = db.collection("claims").where("currentAssigneeIds", "array-contains", op.fromAccountId).orderBy("__name__").limit(MOVE_PAGE);
      if (cursor) q = q.startAfter(cursor);
      const page = await q.get();
      if (page.empty) break;
      const pageCounts: Partial<Record<R, number>> = {};
      let stopped = false;
      for (const doc of page.docs) {
        if (Date.now() >= deadline || (opts.maxClaims !== undefined && processed >= opts.maxClaims)) {
          stopped = true;
          break;
        }
        const r = await perClaim(doc, op);
        processed++;
        if (r === "superseded") {
          // The redirect changed (release, new delegation, expiry): this op ends; a newer op continues on its own terms.
          await flush(pageCounts, { status: "superseded", intent: null, finishedAt: FieldValue.serverTimestamp() });
          return { status: "superseded", counts };
        }
        pageCounts[r] = (pageCounts[r] ?? 0) + 1;
        counts[r] = (counts[r] ?? 0) + 1;
        cursor = doc.id;
      }
      await flush(pageCounts);
      if (stopped) {
        await interruptOp(col, id, "budget");
        return { status: "interrupted", counts };
      }
      if (page.size < MOVE_PAGE) break;
    }
  } catch (e) {
    logger.warn("redirect op interrupted", { col, id, error: e instanceof Error ? e.message : String(e) });
    await interruptOp(col, id, e instanceof Error ? e.message : String(e)).catch(() => undefined);
    return { status: "interrupted", counts };
  }
  await ref.update({ status: "done", intent: null, finishedAt: FieldValue.serverTimestamp() });
  return { status: "done", counts };
}

/**
 * Process redirectMoves/{moveId}. Safe to run repeatedly and concurrently. Each claim moves in its own transaction
 * that re-checks: the department's redirectVersion and target are unchanged, the redirect is still in effect
 * (now < endsAt), the target can process, and the claim is still assigned to the original account at the dept
 * stage. Stops (superseded) when the redirect changed.
 */
export async function processRedirectMove(moveId: string, opts: OpRunOpts = {}): Promise<{ moved: number; status: OpRunStatus }> {
  const r = await driveOp("redirectMoves", moveId, opts, (doc, op) => moveOne(doc.id, op as RedirectMove), { moved: "moved" });
  return { moved: r.counts.moved ?? 0, status: r.status };
}

async function moveOne(claimId: string, move: RedirectMove): Promise<"moved" | "skipped" | "superseded"> {
  return db.runTransaction(async (tx) => {
    const [dSnap, cSnap, tCheck] = await Promise.all([
      tx.get(deptRef(move.deptCode)),
      tx.get(claimRef(claimId)),
      readProcessableTx(tx, move.toAccountId),
    ]);
    const dept = dSnap.data() as Department | undefined;
    if (!dept || (dept.redirectVersion ?? 0) !== move.redirectVersion || dept.redirect?.toId !== move.toAccountId) {
      return "superseded" as const;
    }
    // An expired redirect or a target that can no longer process stops the move (the sweep releases it).
    if (!redirectInEffect(dept.redirect)) return "superseded" as const;
    const target = tCheck.user;
    if (!tCheck.processable || !target) return "superseded" as const;
    const claim = cSnap.data() as ClaimDoc | undefined;
    if (
      !claim ||
      claim.status !== "dept_review" ||
      claim.departmentCode !== move.deptCode ||
      claim.assignee?.stage !== "dept" ||
      claim.assignee.accountId !== move.fromAccountId ||
      claim.assignee.via === "reassign"
    ) {
      return "skipped" as const;
    }
    tx.update(claimRef(claimId), {
      assignee: newAssignee("dept", move.toAccountId, {
        via: "redirect",
        redirectedFrom: { deptCode: move.deptCode, accountId: move.fromAccountId, redirectVersion: move.redirectVersion },
      }),
      currentAssigneeIds: [move.toAccountId],
      assignmentVersion: nextAssignmentVersion(claim),
      viewerIds: union(claim.viewerIds ?? [], move.toAccountId),
      updatedAt: FieldValue.serverTimestamp(),
    });
    incOpen(tx, move.fromAccountId, -1);
    incOpen(tx, move.toAccountId, 1);
    countRedirected(tx, dept, "movedCount");
    writeEvent(tx, claimId, {
      type: "redirected",
      round: claim.round,
      stage: "dept",
      actor: "system",
      fromStatus: "dept_review",
      toStatus: "dept_review",
      details: { from: move.fromAccountId, to: move.toAccountId, redirectVersion: move.redirectVersion },
    });
    enqueueMail(tx, {
      type: "approval_request",
      claimId,
      to: [accountRecipient(target)],
      data: {
        claimNo: claim.claimNo,
        stage: "dept",
        round: claim.round,
        departmentName: claim.departmentName,
        committeeName: claim.committeeName,
        totalCents: claim.totalCents,
        claimantName: claim.claimant?.nameKo ?? "",
        redirectedFromDeptName: move.departmentName,
        redirectKind: redirectKindOf(dept.redirect),
        isResubmit: claim.round > 1,
      },
    });
    return "moved" as const;
  });
}

// retry: processRedirectMove is idempotent (each claim re-checked in its own transaction), so a crash or timeout
// part-way is retried instead of leaving the rest of the waiting claims on the inactive leader.
export const moveRedirectedClaims = onDocumentCreated(
  { document: "redirectMoves/{moveId}", region: REGION, retry: true, timeoutSeconds: 540 },
  async (event) => {
    await processRedirectMove(event.params.moveId);
  },
);

// ---------------------------------------------------------------------------------------------------------
// Worker: return claims moved through a released redirect to the original account (9.14.1, 9.14.10 F).

/**
 * Process redirectReturns/{returnId}. Safe to run repeatedly. Each claim returns in its own transaction that checks
 * (9.14.10 F): the department's redirectVersion is still the release version (no newer redirect) and it has no
 * redirect; the claim is at the same round as listed, at dept_review, assigned to the target THROUGH this redirect
 * (assignee.redirectedFrom = this department + released redirectVersion); the original account is processable.
 * A target approval that committed first leaves the claim alone; a return that commits first makes the target's
 * approval fail (not_assignee) at commit.
 */
export async function processRedirectReturn(returnId: string, opts: OpRunOpts = {}): Promise<{ returned: number; kept: number; status: OpRunStatus }> {
  const r = await driveOp(
    "redirectReturns",
    returnId,
    opts,
    (doc, op) => returnOne(doc.id, Number(doc.get("round") ?? 0), op as RedirectReturn, returnId),
    { returned: "returned", original_unavailable: "keptOriginalUnavailable" },
  );
  return { returned: r.counts.returned ?? 0, kept: r.counts.original_unavailable ?? 0, status: r.status };
}

async function returnOne(
  claimId: string,
  listedRound: number,
  ret: RedirectReturn,
  returnId: string,
): Promise<"returned" | "skipped" | "superseded" | "original_unavailable"> {
  return db.runTransaction(async (tx) => {
    const [dSnap, cSnap, oCheck] = await Promise.all([
      tx.get(deptRef(ret.deptCode)),
      tx.get(claimRef(claimId)),
      readProcessableTx(tx, ret.toAccountId),
    ]);
    const dept = dSnap.data() as Department | undefined;
    // Release op id: this return belongs to the release that set redirectVersion = releaseVersion; anything newer wins.
    if (!dept || (dept.redirectVersion ?? 0) !== ret.releaseVersion || dept.redirect || dept.leaderId !== ret.toAccountId) {
      return "superseded" as const;
    }
    const claim = cSnap.data() as ClaimDoc | undefined;
    const a = claim?.assignee;
    if (
      !claim ||
      claim.round !== listedRound ||
      claim.status !== "dept_review" ||
      claim.departmentCode !== ret.deptCode ||
      a?.stage !== "dept" ||
      a.accountId !== ret.fromAccountId ||
      a.via !== "redirect" ||
      a.redirectedFrom?.deptCode !== ret.deptCode ||
      a.redirectedFrom?.redirectVersion !== ret.redirectVersion
    ) {
      return "skipped" as const;
    }
    const original = oCheck.user;
    if (!oCheck.processable || !original) return "original_unavailable" as const;
    // 6.1 재지정 열람: the target keeps read access to this round (it was assigned in it); viewerIds only grows.
    tx.update(claimRef(claimId), {
      assignee: newAssignee("dept", ret.toAccountId),
      currentAssigneeIds: [ret.toAccountId],
      assignmentVersion: nextAssignmentVersion(claim),
      viewerIds: union(claim.viewerIds ?? [], ret.toAccountId),
      updatedAt: FieldValue.serverTimestamp(),
    });
    incOpen(tx, ret.fromAccountId, -1);
    incOpen(tx, ret.toAccountId, 1);
    tx.set(redirectHistoryRef(ret.deptCode, ret.redirectVersion), { returnedCount: FieldValue.increment(1) }, { merge: true });
    writeEvent(tx, claimId, {
      type: "redirected",
      round: claim.round,
      stage: "dept",
      actor: "system",
      fromStatus: "dept_review",
      toStatus: "dept_review",
      details: { kind: "returned", from: ret.fromAccountId, to: ret.toAccountId, redirectVersion: ret.redirectVersion, returnId },
    });
    // The pending approval mail to the target is cancelled at send (assignee changed); a new one goes to the original.
    enqueueMail(tx, {
      type: "approval_request",
      claimId,
      to: [accountRecipient(original)],
      data: {
        claimNo: claim.claimNo,
        stage: "dept",
        round: claim.round,
        departmentName: claim.departmentName,
        committeeName: claim.committeeName,
        totalCents: claim.totalCents,
        claimantName: claim.claimant?.nameKo ?? "",
        isResubmit: claim.round > 1,
      },
    });
    return "returned" as const;
  });
}

export const returnRedirectedClaims = onDocumentCreated(
  { document: "redirectReturns/{returnId}", region: REGION, retry: true, timeoutSeconds: 540 },
  async (event) => {
    await processRedirectReturn(event.params.returnId);
  },
);

// ---------------------------------------------------------------------------------------------------------
// Automatic releases: 끝나는 날 (daily 08:00 PT job) and target no longer processable (sweep).

/** Release one department's redirect in its own transaction if `decide` (run on fresh reads) says so. */
async function releaseIf(
  deptCode: string,
  decide: (dept: Department, x: ReleaseReads, targetProcessable: boolean, targetDeptOk: boolean) => RedirectEndKind | null,
  mailNotBefore: (endKind: RedirectEndKind) => number | null = () => null,
): Promise<{ released: boolean; endKind: RedirectEndKind | null; returnId: string | null }> {
  const out = await db.runTransaction(async (tx) => {
    const dept = (await tx.get(deptRef(deptCode))).data() as Department | undefined;
    if (!dept?.redirect) return { released: false, endKind: null, returnId: null };
    const r = dept.redirect;
    const [x, tCheck, td] = await Promise.all([
      readReleaseTx(tx, dept),
      readProcessableTx(tx, r.toId),
      tx.get(deptRef(r.toDeptCode)).then((s) => s.data() as Department | undefined),
    ]);
    const targetDeptOk = !!td && orgIsActive(td) && td.leaderId === r.toId;
    const endKind = decide(dept, x!, tCheck.processable, targetDeptOk);
    if (!endKind) return { released: false, endKind: null, returnId: null };
    const res = applyRelease(tx, x!, { endKind, by: "system", returnMoved: true, notBeforeMs: mailNotBefore(endKind) });
    return { released: true, endKind, returnId: res.returnId };
  });
  if (out.returnId) await scheduleRedirectOp("redirectReturns", out.returnId);
  return out;
}

/**
 * 9.14.1 끝나는 날 (run by nightlySweep at 00:05 PT, 7.5): release every redirect whose end has passed (now >= endsAt,
 * 00:00 PT after the last delegated day); return is always on. The release mails wait until 08:00 PT that day
 * (notBefore, 7.5.1 D); the permission change is already in effect at midnight.
 */
export async function expireRedirects(nowMs = Date.now()): Promise<{ expired: string[]; failed: number }> {
  const snap = await db.collection("departments").where("redirect.endsAt", "<=", Timestamp.fromMillis(nowMs)).get();
  const expired: string[] = [];
  let failed = 0;
  const notBefore = pacificWallClockMs(pacificDate(new Date(nowMs)), 8);
  for (const d of snap.docs) {
    try {
      const r = await releaseIf(d.id, (dept) => (redirectInEffect(dept.redirect, nowMs) ? null : "expired"), (k) => (k === "expired" && notBefore > nowMs ? notBefore : null));
      if (r.released) {
        expired.push(d.id);
        if (r.returnId) await processRedirectReturn(r.returnId).catch((e) => logger.warn("redirect return failed", { id: r.returnId, e: String(e) }));
      }
    } catch (e) {
      failed++;
      logger.error("expire redirect failed", { deptCode: d.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { expired, failed };
}

/**
 * 9.14.10 F: a redirect whose target can no longer process (quarantine, mustChange, expired admin-set password,
 * reset, department closed) is released with return. Run by the 30-minute sweep and the daily job. New submissions
 * already skip such a redirect (routing checks the target), so the sweep only has to tidy up.
 */
export async function releaseUnavailableRedirects(): Promise<{ released: string[]; failed: number }> {
  const snap = await db.collection("departments").where("redirect", "!=", null).get();
  const released: string[] = [];
  let failed = 0;
  for (const d of snap.docs) {
    const r = d.get("redirect") as LeaderRedirect | null;
    if (!r?.toId) continue;
    // Cheap pre-check outside the transaction; the transaction decides on fresh reads.
    const [pre, td] = await Promise.all([readProcessable(r.toId), deptRef(r.toDeptCode).get()]);
    const tdDoc = td.data() as Department | undefined;
    if (pre.processable && tdDoc && orgIsActive(tdDoc) && tdDoc.leaderId === r.toId) continue;
    try {
      const out = await releaseIf(d.id, (_dept, _x, ok, tdOk) => (ok && tdOk ? null : "target_unavailable"));
      if (out.released) {
        released.push(d.id);
        if (out.returnId) await processRedirectReturn(out.returnId).catch((e) => logger.warn("redirect return failed", { id: out.returnId, e: String(e) }));
      }
    } catch (e) {
      failed++;
      logger.error("release unavailable redirect failed", { deptCode: d.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { released, failed };
}

/** Moves/returns still pending/running this long after creation are considered stalled and are resumed by the sweep. */
export const STALLED_MOVE_MS = 15 * 60_000;

/** Safety net: resume every redirect move/return left pending/running (worker crashed, retries exhausted, deploy). */
export async function resumeStalledRedirectMoves(now = Date.now()): Promise<{ resumed: string[]; resumedReturns: string[] }> {
  const resumed: string[] = [];
  const resumedReturns: string[] = [];
  for (const [col, list, run] of [
    ["redirectMoves", resumed, processRedirectMove],
    ["redirectReturns", resumedReturns, processRedirectReturn],
  ] as const) {
    const snap = await db.collection(col).where("status", "in", ["pending", "running"]).limit(100).get();
    for (const d of snap.docs) {
      const created = millis(d.get("createdAt"));
      if (created !== null && now - created < STALLED_MOVE_MS) continue; // the trigger may still be working on it
      await run(d.id);
      list.push(d.id);
    }
  }
  return { resumed, resumedReturns };
}

/** redirectMoves queue (7.5): resume an interrupted move/return. Stale gen / other redirectVersion → nothing. */
export interface RedirectTaskPayload {
  path: string;
  kind: "redirect_resume";
  gen: number;
  redirectVersion?: number | null;
}

export async function runRedirectIntent(p: RedirectTaskPayload, nowMs = Date.now()): Promise<OpRunStatus | "early"> {
  const [col, id, ...rest] = String(p?.path ?? "").split("/");
  if ((col !== "redirectMoves" && col !== "redirectReturns") || !id || rest.length) return "stale";
  const d = (await db.doc(`${col}/${id}`).get()).data();
  if (!intentMatches(d, "redirect_resume", p.gen)) return "stale";
  if (p.redirectVersion != null && d!.redirectVersion !== p.redirectVersion) return "stale";
  if (intentOf(d)!.runAt.toMillis() > nowMs) return "early";
  const r = col === "redirectMoves" ? await processRedirectMove(id, { intentGen: p.gen }) : await processRedirectReturn(id, { intentGen: p.gen });
  return r.status;
}

export const redirectMoves = onTaskDispatched<RedirectTaskPayload>(
  {
    region: REGION,
    timeoutSeconds: 540,
    retryConfig: { maxAttempts: 3, minBackoffSeconds: 60 },
    rateLimits: { maxConcurrentDispatches: 2 },
    ...(TASK_INVOKERS.length ? { invoker: TASK_INVOKERS } : {}),
  },
  async (req) => {
    const out = await runRedirectIntent(req.data);
    logger.info("redirect intent", { path: req.data?.path, gen: req.data?.gen, out });
  },
);

// ---------------------------------------------------------------------------------------------------------

export interface CommitteeDepartmentView {
  code: string;
  name: string;
  active: boolean;
  leader: {
    accountId: string;
    status: string;
    holderName: string | null;
    openAssignments: number;
    /** 9.14.10 C: can process right now (valid redirect target). */
    processable: boolean;
    /** 9.10.2 D6: linked login uid (expectAuthUid of [모든 기기 로그아웃]) inside the caller's scope, else null. */
    authUid: string | null;
  } | null;
  redirect: {
    toDeptCode: string;
    toDeptName: string;
    toId: string;
    reason: string;
    setAt: number | null;
    kind: "vacancy" | "delegation";
    endsOn: string | null;
    moveExisting: boolean;
    /** False once 끝나는 날 has passed (the daily job releases it). */
    inEffect: boolean;
    /** Claims still waiting on the original account (처리 대기 (위임 중), 9.14.10 F). */
    pendingOnOriginal: number;
  } | null;
  redirectVersion: number;
  /** Departments whose redirect points at this department's leader. */
  receivesFrom: { code: string; name: string }[];
}

/** dept_review claims assigned to the account (not via an admin reassignment). */
async function waitingOn(accountId: string): Promise<number> {
  const snap = await db.collection("claims").where("status", "==", "dept_review").where("assignee.accountId", "==", accountId).get();
  return snap.docs.filter((d) => d.get("assignee.via") !== "reassign").length;
}

export const getCommitteeDepartmentsDef = defineCallable(
  { schema: z.object({ committeeCode: z.string().min(1).max(10).optional() }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["chair", "admin"] });
    let code = data.committeeCode;
    if (s.accountType === "chair") {
      if (code && code !== s.scopeCode) denied("not_committee_chair");
      code = s.scopeCode ?? undefined;
    }
    const committees =
      s.accountType === "admin"
        ? (await db.collection("committees").get()).docs
            .map((d) => d.data() as Committee)
            .filter((c) => c.claimable !== false)
            .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
            .map((c) => ({ code: c.code, name: c.name, active: orgIsActive(c) }))
        : [];
    if (!code) return { committee: null, committees, departments: [] as CommitteeDepartmentView[] };

    const cSnap = await db.doc(`committees/${code}`).get();
    const committee = cSnap.data() as Committee | undefined;
    if (!committee) notFound("committee_not_found");
    if (s.accountType === "chair" && committee.chairId !== s.accountId) denied("not_committee_chair");
    const depts = (await db.collection("departments").where("committeeCode", "==", code).get()).docs
      .map((d) => d.data() as Department)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.code.localeCompare(b.code));
    const leaderIds = [...new Set(depts.map((d) => d.leaderId).filter((x): x is string => !!x))];
    const checks = new Map((await Promise.all(leaderIds.map((id) => readProcessable(id)))).map((c, i) => [leaderIds[i], c]));
    const nameOf = new Map(depts.map((d) => [d.code, d.name]));
    const nowMs = Date.now();
    const releaseScoped = (u: UserAccount) =>
      u.accountId !== s.accountId &&
      (s.accountType === "admin" || (u.accountType === "dept" && !!s.scopeCode && committeeOfScope(u.scopeCode) === s.scopeCode));
    const departments: CommitteeDepartmentView[] = await Promise.all(
      depts.map(async (d) => {
        const c = d.leaderId ? checks.get(d.leaderId) : undefined;
        const u = c?.user ?? undefined;
        const r = d.redirect as RedirectDoc | null;
        return {
          code: d.code,
          name: d.name,
          active: orgIsActive(d),
          leader: u
            ? {
                accountId: u.accountId,
                status: u.status,
                holderName: u.holderName ?? null,
                openAssignments: u.openAssignments ?? 0,
                processable: !!c?.processable,
                // 9.10.2 D6 expectAuthUid: the linked login, only inside the caller's release scope (9.14.3: admin
                // any account, chair the dept accounts of its own committee); null otherwise or when unlinked.
                authUid: releaseScoped(u) ? (u.authUid ?? null) : null,
              }
            : null,
          redirect: r
            ? {
                toDeptCode: r.toDeptCode,
                toDeptName: nameOf.get(r.toDeptCode) ?? r.toDeptCode,
                toId: r.toId,
                reason: r.reason,
                setAt: millis(r.setAt),
                kind: redirectKindOf(r),
                endsOn: r.endsOn ?? null,
                moveExisting: r.moveExisting !== false,
                inEffect: redirectInEffect(r, nowMs),
                pendingOnOriginal: d.leaderId ? await waitingOn(d.leaderId) : 0,
              }
            : null,
          redirectVersion: d.redirectVersion ?? 0,
          receivesFrom: depts.filter((o) => o.redirect && o.redirect.toId === d.leaderId).map((o) => ({ code: o.code, name: o.name })),
        };
      }),
    );
    return {
      committee: { code: committee.code, name: committee.name, chairId: committee.chairId },
      committees,
      departments,
    };
  },
);

// ---------- getMyRedirectStatus (9.14.1: 원래 부장 화면의 "리다이렉트 중" 안내) ----------

export const getMyRedirectStatusDef = defineCallable({ schema: z.object({}).passthrough() }, async (_data, req) => {
  const s = await requireStaff(req, { types: ["dept"] });
  if (!s.scopeCode) return { redirect: null };
  const dept = (await deptRef(s.scopeCode).get()).data() as Department | undefined;
  if (!dept || dept.leaderId !== s.accountId || !redirectInEffect(dept.redirect)) return { redirect: null };
  const r = dept.redirect as RedirectDoc;
  const td = (await deptRef(r.toDeptCode).get()).data() as Department | undefined;
  return {
    redirect: {
      departmentName: dept.name,
      toDeptName: td?.name ?? r.toDeptCode,
      kind: redirectKindOf(r),
      endsOn: r.endsOn ?? null,
      pendingOnMe: await waitingOn(s.accountId),
    },
  };
});

// ---------- listRedirectHistory (6.3, 8.2 리다이렉트 이력) ----------

export interface RedirectHistoryView {
  id: string;
  deptCode: string;
  departmentName: string;
  committeeCode: string;
  toDeptCode: string;
  toDeptName: string | null;
  toId: string;
  reason: string;
  kind: "vacancy" | "delegation";
  endsOn: string | null;
  setBy: { accountId: string; holderName: string | null } | null;
  setAt: number | null;
  endedAt: number | null;
  endKind: RedirectEndKind | null;
  endedBy: { accountId: string; holderName: string | null } | "system" | null;
  endReason: string | null;
  /** True while this is the department's redirect in effect. */
  current: boolean;
  movedCount: number;
  routedCount: number;
  returnedCount: number;
}

export const listRedirectHistoryDef = defineCallable(
  {
    schema: z.object({
      committeeCode: z.string().min(1).max(10).optional(),
      deptCode: z.string().min(1).max(20).optional(),
      limit: z.number().int().min(1).max(500).default(200),
    }),
  },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["chair", "admin"] });
    let committeeCode = data.committeeCode;
    if (s.accountType === "chair") {
      // A chair sees only the committee they chair.
      if (committeeCode && committeeCode !== s.scopeCode) denied("not_committee_chair");
      committeeCode = s.scopeCode ?? undefined;
      if (!committeeCode) denied("not_committee_chair");
      const committee = (await db.doc(`committees/${committeeCode}`).get()).data() as Committee | undefined;
      if (committee?.chairId !== s.accountId) denied("not_committee_chair");
    }
    // Equality-only queries (no composite index); sorted here.
    let q: FirebaseFirestore.Query = db.collection("redirectHistory");
    if (data.deptCode) q = q.where("deptCode", "==", data.deptCode);
    if (committeeCode) q = q.where("committeeCode", "==", committeeCode);
    const snap = await q.limit(1000).get();
    const depts = new Map<string, Department>();
    const loadDepts = async (codes: string[]) => {
      const need = [...new Set(codes)].filter((c) => c && !depts.has(c));
      if (!need.length) return;
      for (const d of await db.getAll(...need.map(deptRef))) if (d.exists) depts.set(d.id, d.data() as Department);
    };
    await loadDepts(snap.docs.map((d) => String(d.get("deptCode") ?? "")));
    const items: RedirectHistoryView[] = snap.docs
      .map((d) => {
        const h = d.data() as RedirectHistory;
        const dept = depts.get(h.deptCode);
        const current = !h.endedAt && !!dept?.redirect && (dept.redirectVersion ?? 0) === h.redirectVersion;
        return {
          id: d.id,
          deptCode: h.deptCode,
          departmentName: h.departmentName ?? dept?.name ?? h.deptCode,
          committeeCode: h.committeeCode,
          toDeptCode: h.toDeptCode,
          toDeptName: h.toDeptName ?? null,
          toId: h.toId,
          reason: h.reason ?? "",
          kind: h.kind ?? "vacancy",
          endsOn: h.endsOn ?? null,
          setBy: h.setBy ? { accountId: h.setBy.accountId, holderName: h.setBy.holderName ?? null } : null,
          setAt: tsMillis(h.setAt),
          endedAt: tsMillis(h.endedAt),
          endKind: h.endKind ?? null,
          endedBy: h.endedBy ?? null,
          endReason: h.endReason ?? null,
          current,
          movedCount: h.movedCount ?? 0,
          routedCount: h.routedCount ?? 0,
          returnedCount: h.returnedCount ?? 0,
        };
      })
      .sort((a, b) => (b.setAt ?? 0) - (a.setAt ?? 0))
      .slice(0, data.limit);
    await loadDepts(items.filter((i) => !i.toDeptName).map((i) => i.toDeptCode));
    for (const i of items) if (!i.toDeptName) i.toDeptName = depts.get(i.toDeptCode)?.name ?? null;
    return { committeeCode: committeeCode ?? null, items };
  },
);

const tsMillis = (v: unknown) => millis(v as { toMillis(): number } | null | undefined);
