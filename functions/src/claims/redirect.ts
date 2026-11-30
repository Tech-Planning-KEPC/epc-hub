// Leader redirect for departments without an active leader (design.md 6.3, 6.7 "리다이렉트 이동", 11).
// setLeaderRedirect validates everything in one transaction and bumps redirectVersion; claims already waiting
// on the original leader account are moved by a worker (redirectMoves/{deptCode}_{version} + trigger), one
// transaction per claim, stopping as soon as the redirect changes. The trigger retries on failure and a
// scheduled sweep (resumeRedirectMoves) resumes moves left pending/running, so a crash cannot strand claims.
//
// Redirect history (6.3 관리자는 리다이렉트 이력(기간·이동 건수·설정 위원장)을 본다): one document per
// redirect period, redirectHistory/{deptCode}_{redirectVersion}, created when a redirect is set, closed when it
// is changed/cleared (auto-clear on leader registration calls closeRedirectHistory too). movedCount counts
// waiting claims moved by the worker; routedCount counts claims assigned through the redirect at submit time.
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { REGION, TIME_ZONE } from "../shared/constants";
import type { Committee, Department, UserAccount } from "../shared/types";
import { isValidReason } from "../shared/claimRules";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { actorOf, recheckStaffInTx, requireStaff } from "../lib/session";
import { denied, invalid, notFound, precondition } from "../lib/errors";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import {
  accountRecipient,
  claimRef,
  incOpen,
  isActiveUser,
  millis,
  newAssignee,
  orgIsActive,
  union,
  userRef,
  writeEvent,
  type ClaimDoc,
} from "./common";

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
}

const deptRef = (code: string) => db.doc(`departments/${code}`);
export const redirectMoveId = (deptCode: string, version: number) => `${deptCode}_${version}`;

// ---------- redirect history ----------

export type RedirectEndKind = "changed" | "cleared" | "auto_cleared";

export interface RedirectHistory {
  deptCode: string;
  departmentName: string;
  committeeCode: string;
  toDeptCode: string;
  toDeptName: string | null;
  toId: string;
  reason: string;
  setBy: { accountId: string; authUid: string; holderName?: string | null };
  setAt: unknown;
  redirectVersion: number;
  endedAt: unknown | null;
  endKind: RedirectEndKind | null;
  endedBy: { accountId: string; holderName: string | null } | "system" | null;
  endReason: string | null;
  /** Waiting claims moved to the target by the move worker. */
  movedCount: number;
  /** Claims assigned through this redirect at submit/resubmit time. */
  routedCount: number;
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
    setBy: r.setBy,
    setAt: r.setAt ?? null,
    redirectVersion: dept.redirectVersion ?? 0,
  };
}

/**
 * Close the history record of the department's current redirect (write only; call after all reads).
 * Used here for change/clear and by the accounts module for the auto-clear on leader registration.
 */
export function closeRedirectHistory(
  tx: Transaction,
  dept: Department,
  end: { kind: RedirectEndKind; by: { accountId: string; holderName: string | null } | "system"; reason?: string | null },
): void {
  if (!dept.redirect) return;
  tx.set(
    redirectHistoryRef(dept.code, dept.redirectVersion ?? 0),
    { ...historyBase(dept), endedAt: Timestamp.now(), endKind: end.kind, endedBy: end.by, endReason: end.reason ?? null },
    { merge: true },
  );
}

/** Count one claim assigned through the department's current redirect (write only). */
export function countRedirected(tx: Transaction, dept: Department, field: "movedCount" | "routedCount"): void {
  if (!dept.redirect) return;
  tx.set(redirectHistoryRef(dept.code, dept.redirectVersion ?? 0), { ...historyBase(dept), [field]: FieldValue.increment(1) }, { merge: true });
}

export const setLeaderRedirectDef = defineCallable(
  {
    schema: z.object({
      deptCode: z.string().min(1).max(20),
      /** null clears the redirect. */
      toDeptCode: z.string().min(1).max(20).nullable(),
      reason: z.string().max(400).default(""),
    }),
  },
  async (data, req) => {
    const reason = data.reason.trim();
    if (data.toDeptCode && !isValidReason(reason)) invalid("reason_too_short", "사유를 5자 이상 적어 주세요.");
    if (reason.length > 200) invalid("reason_too_long");
    const s = await requireStaff(req, { types: ["chair", "admin"] });

    return db.runTransaction(async (tx) => {
      const dSnap = await tx.get(deptRef(data.deptCode));
      const dept = dSnap.data() as Department | undefined;
      if (!dept) notFound("department_not_found");
      const cSnap = await tx.get(db.doc(`committees/${dept.committeeCode}`));
      const committee = cSnap.data() as Committee | undefined;
      const chairUser = committee?.chairId ? ((await tx.get(userRef(committee.chairId))).data() as UserAccount | undefined) : undefined;
      const me = await recheckStaffInTx(tx, s);
      if (s.accountType === "chair" && (s.scopeCode !== dept.committeeCode || committee?.chairId !== s.accountId)) {
        denied("not_committee_chair");
      }
      if (!dept.leaderId) precondition("no_leader_account");
      const leaderSnap = await tx.get(userRef(dept.leaderId));
      const leader = leaderSnap.data() as UserAccount | undefined;
      const version = (dept.redirectVersion ?? 0) + 1;

      if (data.toDeptCode === null) {
        // ---- clear ----
        if (!dept.redirect) precondition("no_redirect", "설정된 리다이렉트가 없습니다.");
        const prevTargetSnap = await tx.get(userRef(dept.redirect.toId));
        const prevTarget = prevTargetSnap.data() as UserAccount | undefined;
        const prevTargetDept = (await tx.get(deptRef(dept.redirect.toDeptCode))).data() as Department | undefined;
        closeRedirectHistory(tx, dept, { kind: "cleared", by: { accountId: s.accountId, holderName: me.holderName ?? null }, reason: reason || null });
        tx.update(deptRef(dept.code), {
          redirect: null,
          redirectVersion: version,
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: s.accountId,
        });
        writeAudit(tx, {
          action: "redirect.clear",
          actor: { accountId: s.accountId, authUid: s.uid },
          target: `departments/${dept.code}`,
          reason: reason || null,
          details: { toDeptCode: dept.redirect.toDeptCode, toId: dept.redirect.toId, redirectVersion: version, holderName: me.holderName },
        });
        if (prevTarget) {
          enqueueMail(tx, {
            type: "redirect_changed",
            to: [accountRecipient(prevTarget)],
            cc: chairUser ? [accountRecipient(chairUser)] : [],
            data: {
              departmentName: dept.name,
              targetDepartmentName: prevTargetDept?.name ?? dept.redirect.toDeptCode,
              action: "cleared",
              reason: reason || null,
            },
          });
        }
        return { redirectVersion: version, moveId: null as string | null };
      }

      // ---- set (all checks of 6.3 in this transaction) ----
      if (data.toDeptCode === dept.code) precondition("redirect_self", "자기 부서로는 리다이렉트할 수 없습니다.");
      const tdSnap = await tx.get(deptRef(data.toDeptCode));
      const td = tdSnap.data() as Department | undefined;
      if (!td) notFound("department_not_found");
      if (td.committeeCode !== dept.committeeCode) precondition("redirect_other_committee", "같은 위원회의 부서만 고를 수 있습니다.");
      if (!orgIsActive(td) || !td.leaderId) precondition("target_not_active", "대상 부서의 부장 계정이 사용 중이 아닙니다.");
      if (td.leaderId === dept.leaderId) precondition("redirect_self");
      const [tuSnap, chainSnap] = await Promise.all([
        tx.get(userRef(td.leaderId)),
        tx.get(db.collection("departments").where("redirect.toId", "==", dept.leaderId).limit(5)),
      ]);
      const tu = tuSnap.data() as UserAccount | undefined;
      if (isActiveUser(leader)) precondition("leader_active", "부장 계정이 사용 중인 부서는 리다이렉트할 수 없습니다.");
      if (!isActiveUser(tu)) precondition("target_not_active", "대상 부서의 부장 계정이 사용 중이 아닙니다.");
      if (td.redirect) precondition("target_redirected", "대상 부서가 다른 곳으로 리다이렉트되어 있습니다.");
      if (chainSnap.docs.some((d) => d.id !== dept.code)) {
        precondition("leader_is_redirect_target", "이 부서의 부장 계정이 다른 부서의 리다이렉트 대상입니다.");
      }

      const redirect = {
        toDeptCode: td.code,
        toId: td.leaderId,
        reason,
        setBy: { accountId: s.accountId, authUid: s.uid },
        setAt: Timestamp.now(),
      };
      const holderName = actorOf(s, me).holderName ?? null;
      if (dept.redirect) closeRedirectHistory(tx, dept, { kind: "changed", by: { accountId: s.accountId, holderName }, reason });
      const history: RedirectHistory = {
        deptCode: dept.code,
        departmentName: dept.name,
        committeeCode: dept.committeeCode,
        toDeptCode: td.code,
        toDeptName: td.name,
        toId: td.leaderId,
        reason,
        setBy: { ...redirect.setBy, holderName },
        setAt: redirect.setAt,
        redirectVersion: version,
        endedAt: null,
        endKind: null,
        endedBy: null,
        endReason: null,
        movedCount: 0,
        routedCount: 0,
      };
      tx.set(redirectHistoryRef(dept.code, version), history);
      tx.update(deptRef(dept.code), {
        redirect,
        redirectVersion: version,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: s.accountId,
      });
      const moveId = redirectMoveId(dept.code, version);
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
      };
      tx.create(db.doc(`redirectMoves/${moveId}`), move);
      writeAudit(tx, {
        action: dept.redirect ? "redirect.change" : "redirect.set",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `departments/${dept.code}`,
        reason,
        details: {
          toDeptCode: td.code,
          toId: td.leaderId,
          previous: dept.redirect ? { toDeptCode: dept.redirect.toDeptCode, toId: dept.redirect.toId } : null,
          redirectVersion: version,
          holderName: actorOf(s, me).holderName,
        },
      });
      enqueueMail(tx, {
        type: "redirect_changed",
        to: [accountRecipient(tu)],
        cc: chairUser ? [accountRecipient(chairUser)] : [],
        data: { departmentName: dept.name, targetDepartmentName: td.name, action: "set", reason },
      });
      return { redirectVersion: version, moveId: moveId as string | null };
    });
  },
);

// ---------------------------------------------------------------------------------------------------------
// Worker: move claims waiting on the original leader account to the redirect target (6.3).

const MOVE_PAGE = 50;

/**
 * Process redirectMoves/{moveId}. Safe to run repeatedly. Each claim moves in its own transaction that
 * re-checks: the department's redirectVersion and target are unchanged, and the claim is still assigned to
 * the original account at the dept stage. Stops (superseded) when the redirect changed.
 */
export async function processRedirectMove(moveId: string): Promise<{ moved: number; status: RedirectMove["status"] }> {
  const moveRef = db.doc(`redirectMoves/${moveId}`);
  const move = (await moveRef.get()).data() as RedirectMove | undefined;
  if (!move || move.status === "done" || move.status === "superseded") return { moved: 0, status: move?.status ?? "done" };
  await moveRef.update({ status: "running" });

  let moved = 0;
  let cursor: string | null = null;
  for (;;) {
    let q = db
      .collection("claims")
      .where("currentAssigneeIds", "array-contains", move.fromAccountId)
      .orderBy("__name__")
      .limit(MOVE_PAGE);
    if (cursor) q = q.startAfter(cursor);
    const page = await q.get();
    if (page.empty) break;
    for (const doc of page.docs) {
      const r = await moveOne(doc.id, move);
      if (r === "superseded") {
        await moveRef.update({ status: "superseded", moved: FieldValue.increment(moved), finishedAt: FieldValue.serverTimestamp() });
        return { moved, status: "superseded" };
      }
      if (r === "moved") moved++;
    }
    cursor = page.docs[page.docs.length - 1].id;
    if (page.size < MOVE_PAGE) break;
  }
  await moveRef.update({ status: "done", moved: FieldValue.increment(moved), finishedAt: FieldValue.serverTimestamp() });
  return { moved, status: "done" };
}

async function moveOne(claimId: string, move: RedirectMove): Promise<"moved" | "skipped" | "superseded"> {
  return db.runTransaction(async (tx) => {
    const [dSnap, cSnap, tSnap] = await Promise.all([
      tx.get(deptRef(move.deptCode)),
      tx.get(claimRef(claimId)),
      tx.get(userRef(move.toAccountId)),
    ]);
    const dept = dSnap.data() as Department | undefined;
    if (!dept || (dept.redirectVersion ?? 0) !== move.redirectVersion || dept.redirect?.toId !== move.toAccountId) {
      return "superseded" as const;
    }
    const target = tSnap.data() as UserAccount | undefined;
    if (!isActiveUser(target)) return "superseded" as const;
    const claim = cSnap.data() as ClaimDoc | undefined;
    if (
      !claim ||
      claim.status !== "dept_review" ||
      claim.departmentCode !== move.deptCode ||
      claim.assignee?.stage !== "dept" ||
      claim.assignee.accountId !== move.fromAccountId
    ) {
      return "skipped" as const;
    }
    tx.update(claimRef(claimId), {
      assignee: newAssignee("dept", move.toAccountId, {
        via: "redirect",
        redirectedFrom: { deptCode: move.deptCode, accountId: move.fromAccountId, redirectVersion: move.redirectVersion },
      }),
      currentAssigneeIds: [move.toAccountId],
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

/** Moves still pending/running this long after creation are considered stalled and are resumed by the sweep. */
export const STALLED_MOVE_MS = 15 * 60_000;

/** Safety net: resume every redirect move left pending/running (worker crashed, retries exhausted, deploy). */
export async function resumeStalledRedirectMoves(now = Date.now()): Promise<{ resumed: string[] }> {
  const snap = await db.collection("redirectMoves").where("status", "in", ["pending", "running"]).limit(100).get();
  const resumed: string[] = [];
  for (const d of snap.docs) {
    const created = millis(d.get("createdAt"));
    if (created !== null && now - created < STALLED_MOVE_MS) continue; // the trigger may still be working on it
    await processRedirectMove(d.id);
    resumed.push(d.id);
  }
  return { resumed };
}

export const resumeRedirectMoves = onSchedule(
  { region: REGION, timeZone: TIME_ZONE, schedule: "every 30 minutes", timeoutSeconds: 540, retryCount: 0 },
  async () => {
    await resumeStalledRedirectMoves();
  },
);

// ---------------------------------------------------------------------------------------------------------

export interface CommitteeDepartmentView {
  code: string;
  name: string;
  active: boolean;
  leader: { accountId: string; status: string; holderName: string | null; openAssignments: number } | null;
  redirect: { toDeptCode: string; toDeptName: string; toId: string; reason: string; setAt: number | null } | null;
  redirectVersion: number;
  /** Departments whose redirect points at this department's leader. */
  receivesFrom: { code: string; name: string }[];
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
    const leaderIds = depts.map((d) => d.leaderId).filter((x): x is string => !!x);
    const users = new Map<string, UserAccount>();
    if (leaderIds.length) {
      for (const snap of await db.getAll(...leaderIds.map(userRef))) {
        if (snap.exists) users.set(snap.id, snap.data() as UserAccount);
      }
    }
    const nameOf = new Map(depts.map((d) => [d.code, d.name]));
    const departments: CommitteeDepartmentView[] = depts.map((d) => {
      const u = d.leaderId ? users.get(d.leaderId) : undefined;
      return {
        code: d.code,
        name: d.name,
        active: orgIsActive(d),
        leader: u
          ? { accountId: u.accountId, status: u.status, holderName: u.holderName ?? null, openAssignments: u.openAssignments ?? 0 }
          : null,
        redirect: d.redirect
          ? {
              toDeptCode: d.redirect.toDeptCode,
              toDeptName: nameOf.get(d.redirect.toDeptCode) ?? d.redirect.toDeptCode,
              toId: d.redirect.toId,
              reason: d.redirect.reason,
              setAt: millis(d.redirect.setAt),
            }
          : null,
        redirectVersion: d.redirectVersion ?? 0,
        receivesFrom: depts.filter((o) => o.redirect && o.redirect.toId === d.leaderId).map((o) => ({ code: o.code, name: o.name })),
      };
    });
    return {
      committee: { code: committee.code, name: committee.name, chairId: committee.chairId },
      committees,
      departments,
    };
  },
);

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
          setBy: h.setBy ? { accountId: h.setBy.accountId, holderName: h.setBy.holderName ?? null } : null,
          setAt: tsMillis(h.setAt),
          endedAt: tsMillis(h.endedAt),
          endKind: h.endKind ?? null,
          endedBy: h.endedBy ?? null,
          endReason: h.endReason ?? null,
          current,
          movedCount: h.movedCount ?? 0,
          routedCount: h.routedCount ?? 0,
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
