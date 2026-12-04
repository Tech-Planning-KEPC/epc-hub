// Admin workflow functions: reassign (6.1), admin queue (Q25, 6.7), queue rejection, cancel restore (6.6, 6.7).
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import type { AuthAccount, Committee, Department, UserAccount, ClaimFile } from "../shared/types";
import { isValidReason } from "../shared/claimRules";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { actorOf, recheckStaffInTx, requireStaff } from "../lib/session";
import { invalid, precondition } from "../lib/errors";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { prepareReservations, type ReceiptForReservation } from "../duplicates/reserve";
import { prepareRejection } from "./approve";
import { purposesFor } from "../claimant/links";
import { processableReason, readProcessableTx } from "../accounts/processable";
import { authAccountRef } from "../accounts/model";
import {
  accountRecipient,
  claimRef,
  getClaimTx,
  incOpen,
  millis,
  newAssignee,
  nextAssignmentVersion,
  orgIsActive,
  orgUsable,
  union,
  userRef,
  writeEvent,
  type ClaimDoc,
} from "./common";

const DAY_MS = 86_400_000;
export const ADMIN_QUEUE_REJECT_DAYS = 7;
export const RESTORE_DAYS = 30;

function cleanReason(raw: string): string {
  const r = raw.trim();
  if (!isValidReason(r)) invalid("reason_too_short", "사유를 5자 이상 적어 주세요.");
  if (r.length > 200) invalid("reason_too_long");
  return r;
}

// ---------- reassign targets (6.1) ----------

export interface TargetView {
  accountId: string;
  accountType: "dept" | "chair";
  label: string;
  holderName: string | null;
}

interface OrgIndex {
  deptByCode: Map<string, Department>;
  committees: Map<string, Committee>;
}

/**
 * Who may take over the current stage:
 *  - dept stage: processable (9.14.10 C) dept accounts of the same committee (not the current assignee); if there is none,
 *    the committee's chair account (then the chair stage must go to another chair, 6.7).
 *  - chair stage (incl. admin queue): processable chair accounts of other committees that did not approve the dept stage.
 */
export function reassignTargets(claim: ClaimDoc, activeUsers: UserAccount[], org: OrgIndex): TargetView[] {
  const a = claim.assignee;
  if (!a || (claim.status !== "dept_review" && claim.status !== "chair_review")) return [];
  const current = a.accountId;
  const deptApprover = claim.approvals?.dept?.accountId ?? null;
  const view = (u: UserAccount): TargetView => ({
    accountId: u.accountId,
    accountType: u.accountType as "dept" | "chair",
    label: u.label,
    holderName: u.holderName ?? null,
  });
  if (a.stage === "dept") {
    const leaders = activeUsers.filter(
      (u) =>
        u.accountType === "dept" &&
        u.accountId !== current &&
        !!u.scopeCode &&
        org.deptByCode.get(u.scopeCode)?.committeeCode === claim.committeeCode &&
        orgIsActive(org.deptByCode.get(u.scopeCode)),
    );
    if (leaders.length) return leaders.map(view);
    const chairId = org.committees.get(claim.committeeCode)?.chairId;
    const chair = activeUsers.find((u) => u.accountId === chairId && u.accountId !== current);
    return chair ? [view(chair)] : [];
  }
  return activeUsers
    .filter(
      (u) =>
        u.accountType === "chair" &&
        u.accountId !== current &&
        u.accountId !== deptApprover &&
        u.scopeCode !== claim.committeeCode &&
        orgIsActive(org.committees.get(u.scopeCode ?? "")),
    )
    .map(view);
}

/** Accounts that can process right now (9.14.10 C): active users whose linked login passes processableReason. */
async function processableUsers(): Promise<UserAccount[]> {
  const users = (await db.collection("users").where("status", "==", "active").get()).docs.map((d) => d.data() as UserAccount);
  const withLogin = users.filter((u) => !!u.authUid && (u.accountType === "dept" || u.accountType === "chair"));
  if (!withLogin.length) return [];
  const logins = await db.getAll(...withLogin.map((u) => authAccountRef(u.authUid!)));
  const nowMs = Date.now();
  return withLogin.filter((u, i) => processableReason(u, (logins[i].data() as AuthAccount | undefined) ?? null, nowMs) === null);
}

async function loadOrg(): Promise<{ activeUsers: UserAccount[]; org: OrgIndex }> {
  const [users, depts, comms] = await Promise.all([
    processableUsers(),
    db.collection("departments").get(),
    db.collection("committees").get(),
  ]);
  return {
    activeUsers: users,
    org: {
      deptByCode: new Map(depts.docs.map((d) => [d.id, d.data() as Department])),
      committees: new Map(comms.docs.map((d) => [d.id, d.data() as Committee])),
    },
  };
}

// ---------- adminReassign ----------

export const adminReassignDef = defineCallable(
  {
    schema: z.object({
      claimId: z.string().min(1).max(128),
      toAccountId: z.string().min(1).max(60),
      reason: z.string().max(400),
      stage: z.enum(["dept", "chair"]),
      round: z.number().int().min(1),
      fromAccountId: z.string().min(1).max(60).nullable(),
    }),
  },
  async (data, req) => {
    const reason = cleanReason(data.reason);
    const s = await requireStaff(req, { types: ["admin"] });
    return db.runTransaction(async (tx) => {
      const claim = await getClaimTx(tx, data.claimId);
      const me = await recheckStaffInTx(tx, s);
      const a = claim.assignee;
      // Reassignment only at the dept/chair stages and the admin queue (6.7); never at the finance stage.
      if (!a || (claim.status !== "dept_review" && claim.status !== "chair_review") || a.stage === "finance") {
        precondition("not_reassignable", "재지정할 수 있는 단계가 아닙니다.");
      }
      if ((claim.status === "dept_review") !== (a.stage === "dept")) precondition("not_reassignable");
      if (data.stage !== a.stage || data.round !== claim.round || data.fromAccountId !== a.accountId) precondition("claim_changed", "청구 상태가 바뀌었습니다.");
      if (data.toAccountId === a.accountId) precondition("same_assignee", "이미 그 계정이 담당입니다.");

      // 9.14.10 C: only an account that can process right now.
      const tCheck = await readProcessableTx(tx, data.toAccountId);
      const target = tCheck.user ?? undefined;
      if (!tCheck.processable || !target) precondition("target_not_active", "지금 처리할 수 있는 계정만 고를 수 있습니다.");
      const committee = (await tx.get(db.doc(`committees/${claim.committeeCode}`))).data() as Committee | undefined;
      await checkTarget(tx, claim, target, committee);

      // ---- writes ----
      const from = a.accountId;
      incOpen(tx, from, -1);
      incOpen(tx, target.accountId, 1);
      tx.update(claimRef(data.claimId), {
        assignee: newAssignee(a.stage, target.accountId, { via: "reassign" }),
        currentAssigneeIds: [target.accountId],
        assignmentVersion: nextAssignmentVersion(claim),
        // The previous assignee keeps read access (history), so viewerIds only grows (6.1).
        viewerIds: union(claim.viewerIds ?? [], target.accountId),
        updatedAt: FieldValue.serverTimestamp(),
      });
      const actor = actorOf(s, me);
      writeEvent(tx, data.claimId, {
        type: "reassigned",
        round: claim.round,
        stage: a.stage,
        actor,
        reason,
        fromStatus: claim.status,
        toStatus: claim.status,
        details: { from, to: target.accountId, fromAdminQueue: a.role === "admin_queue" },
      });
      writeAudit(tx, {
        action: "claim.reassign",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `claims/${data.claimId}`,
        reason,
        details: { stage: a.stage, from, to: target.accountId, claimNo: claim.claimNo },
      });
      enqueueMail(tx, {
        type: "reassigned",
        claimId: data.claimId,
        to: [accountRecipient(target)],
        cc: [{ kind: "admins" }],
        data: { claimNo: claim.claimNo, stage: a.stage, reason },
      });
      return { stage: a.stage, accountId: target.accountId };
    });
  },
);

async function checkTarget(tx: Transaction, claim: ClaimDoc, target: UserAccount, committee: Committee | undefined) {
  const a = claim.assignee!;
  if (a.stage === "dept") {
    if (target.accountType === "dept") {
      const td = target.scopeCode ? ((await tx.get(db.doc(`departments/${target.scopeCode}`))).data() as Department | undefined) : undefined;
      if (!td || td.committeeCode !== claim.committeeCode || !orgIsActive(td)) {
        precondition("target_out_of_scope", "같은 위원회의 부장 계정만 고를 수 있습니다.");
      }
      return;
    }
    if (target.accountType === "chair" && committee?.chairId === target.accountId) {
      // Allowed only when no other active leader exists in the committee (15, 17 위원회).
      const depts = await tx.get(db.collection("departments").where("committeeCode", "==", claim.committeeCode));
      const leaderIds = depts.docs
        .map((d) => d.data() as Department)
        .filter((d) => orgIsActive(d) && d.leaderId && d.leaderId !== a.accountId)
        .map((d) => d.leaderId!);
      if (leaderIds.length) {
        const leaders = await Promise.all(leaderIds.map((id) => readProcessableTx(tx, id)));
        if (leaders.some((l) => l.processable)) {
          precondition("other_leader_available", "같은 위원회에 사용 중인 다른 부장 계정이 있습니다.");
        }
      }
      return;
    }
    precondition("target_out_of_scope", "같은 위원회의 부장 계정만 고를 수 있습니다.");
  }
  // chair stage
  if (target.accountType !== "chair" || target.scopeCode === claim.committeeCode) {
    precondition("target_out_of_scope", "다른 위원회의 위원장 계정만 고를 수 있습니다.");
  }
  if (claim.approvals?.dept?.accountId === target.accountId) precondition("same_account_twice");
}

// ---------- listAdminQueue ----------

export interface QueueItem {
  claimId: string;
  claimNo: string;
  round: number;
  status: string;
  stage: string | null;
  committeeCode: string;
  committeeName: string;
  departmentName: string;
  totalCents: number;
  submittedAt: number | null;
  assignee: { accountId: string | null; accountStatus: string | null; via: string; role: string | null; since: number | null } | null;
  inAdminQueue: boolean;
  /** Admin may reject queued claims after 7 days (6.7). */
  canReject: boolean;
  rejectableAt: number | null;
  targets: TargetView[];
}

export const listAdminQueueDef = defineCallable(
  { schema: z.object({ claimId: z.string().min(1).max(128).optional() }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"] });
    void s;
    const { activeUsers, org } = await loadOrg();
    const userStatus = new Map<string, string>();
    const describe = async (id: string, c: ClaimDoc): Promise<QueueItem> => {
      const a = c.assignee;
      let accountStatus: string | null = null;
      if (a?.accountId) {
        if (!userStatus.has(a.accountId)) {
          const u = (await userRef(a.accountId).get()).data() as UserAccount | undefined;
          userStatus.set(a.accountId, u?.status ?? "missing");
        }
        accountStatus = userStatus.get(a.accountId)!;
      }
      const inQueue = a?.role === "admin_queue" && c.status === "chair_review";
      const since = millis(a?.since);
      const rejectableAt = inQueue && since !== null ? since + ADMIN_QUEUE_REJECT_DAYS * DAY_MS : null;
      return {
        claimId: id,
        claimNo: c.claimNo,
        round: c.round,
        status: c.status,
        stage: a?.stage ?? null,
        committeeCode: c.committeeCode,
        committeeName: c.committeeName,
        departmentName: c.departmentName,
        totalCents: c.totalCents,
        submittedAt: millis(c.submittedAt),
        assignee: a ? { accountId: a.accountId, accountStatus, via: a.via, role: a.role, since } : null,
        inAdminQueue: inQueue,
        canReject: rejectableAt !== null && Date.now() >= rejectableAt,
        rejectableAt,
        targets: reassignTargets(c, activeUsers, org),
      };
    };

    if (data.claimId) {
      const snap = await claimRef(data.claimId).get();
      if (!snap.exists) return { item: null };
      return { item: await describe(snap.id, snap.data() as ClaimDoc) };
    }

    const pending = await db.collection("claims").where("status", "in", ["dept_review", "chair_review"]).get();
    const queue: QueueItem[] = [];
    const noHandler: QueueItem[] = [];
    for (const d of pending.docs) {
      const item = await describe(d.id, d.data() as ClaimDoc);
      if (item.inAdminQueue) queue.push(item);
      // "처리자 없음": the assigned account is not active and nobody can take over, or a queued claim with no target.
      const stuck = item.assignee?.accountStatus && item.assignee.accountStatus !== "active";
      if ((item.inAdminQueue && item.targets.length === 0) || stuck) noHandler.push(item);
    }
    const byTime = (x: QueueItem, y: QueueItem) => (x.assignee?.since ?? 0) - (y.assignee?.since ?? 0);
    queue.sort(byTime);
    noHandler.sort(byTime);
    const role = ((await db.doc("roles/finance").get()).data() ?? {}) as { activeAccounts?: number; openWork?: number };
    return {
      queue,
      noHandler,
      finance: { activeAccounts: role.activeAccounts ?? 0, openWork: role.openWork ?? 0 },
    };
  },
);

// ---------- adminRejectQueued ----------

export const adminRejectQueuedDef = defineCallable(
  { schema: z.object({ claimId: z.string().min(1).max(128), reason: z.string().max(400), stage: z.literal("chair"), round: z.number().int().min(1) }) },
  async (data, req) => {
    const reason = cleanReason(data.reason);
    const s = await requireStaff(req, { types: ["admin"] });
    return db.runTransaction(async (tx) => {
      const claim = await getClaimTx(tx, data.claimId);
      const me = await recheckStaffInTx(tx, s);
      if (claim.status !== "chair_review" || claim.assignee?.role !== "admin_queue") {
        precondition("not_in_admin_queue", "관리자 대기열에 있는 청구가 아닙니다.");
      }
      if (claim.round !== data.round || claim.assignee.stage !== data.stage) precondition("claim_changed");
      const since = millis(claim.assignee.since) ?? Date.now();
      if (Date.now() < since + ADMIN_QUEUE_REJECT_DAYS * DAY_MS) {
        precondition("queue_too_recent", "대기열에 들어온 지 7일이 지나야 반려할 수 있습니다.");
      }
      const prep = await prepareRejection(tx, data.claimId, claim, "chair");
      // ---- writes ---- (no openAssignments change: the queue has no personal assignee, 6.7)
      const actor = actorOf(s, me);
      prep.commit(tx, actor, reason, "admin_queue");
      writeAudit(tx, {
        action: "claim.admin_queue_reject",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `claims/${data.claimId}`,
        reason,
        details: { claimNo: claim.claimNo, round: claim.round },
      });
      return { status: "rejected" as const };
    });
  },
);

// ---------- adminRestoreCancelledClaim ----------

export const adminRestoreCancelledClaimDef = defineCallable(
  { schema: z.object({ claimId: z.string().min(1).max(128), reason: z.string().max(400) }) },
  async (data, req) => {
    const reason = cleanReason(data.reason);
    const s = await requireStaff(req, { types: ["admin"] });
    return db.runTransaction(async (tx) => {
      const claim = await getClaimTx(tx, data.claimId);
      const me = await recheckStaffInTx(tx, s);
      if (claim.status !== "cancelled") precondition("not_cancelled", "취소된 청구가 아닙니다.");
      const cancelledAt = millis(claim.cancelled?.at) ?? 0;
      if (Date.now() > cancelledAt + RESTORE_DAYS * DAY_MS) precondition("restore_expired", "취소 후 30일이 지나 복구할 수 없습니다.");
      // Q28: once per claim.
      if ((claim.restoreNo ?? 0) >= 1) precondition("already_restored", "이미 한 번 복구한 청구입니다.");

      // Serialized with organization closing via the same documents (6.7 복구와 조직 종료의 직렬화).
      const [dSnap, cSnap] = await Promise.all([
        tx.get(db.doc(`departments/${claim.departmentCode}`)),
        tx.get(db.doc(`committees/${claim.committeeCode}`)),
      ]);
      const dept = dSnap.data() as Department | undefined;
      if (!orgUsable(dept) || !orgUsable(cSnap.data() as Committee | undefined) || dept!.committeeCode !== claim.committeeCode) {
        precondition("department_closed", "부서나 위원회가 사용 중지되어 복구할 수 없습니다.");
      }

      const fileIds = [...new Set((claim.entries ?? []).flatMap((e) => e.fileIds ?? []))];
      const fileSnaps = fileIds.length ? await tx.getAll(...fileIds.map((f) => db.doc(`claims/${data.claimId}/files/${f}`))) : [];
      const files = new Map(fileSnaps.map((f) => [f.id, f.data() as ClaimFile | undefined]));
      const receipts: ReceiptForReservation[] = (claim.entries ?? []).map((e) => ({
        receiptId: e.receiptId,
        receiptDate: e.receiptDate,
        merchantKey: e.merchantKey ?? null,
        receiptAmountCents: e.receiptAmountCents,
        files: (e.fileIds ?? []).map((fileId) => ({ fileId, originalSha256: files.get(fileId)?.originalSha256 ?? "" })),
        exceptionReason: e.duplicateException?.reason ?? null,
      }));
      const prep = await prepareReservations(tx, { claimId: data.claimId, round: claim.round, receipts, mode: "restore" });
      if (!prep.ok) {
        precondition("restore_conflict", "같은 영수증이 다른 청구에 쓰이고 있어 복구할 수 없습니다.", { conflicts: prep.conflicts });
      }

      // ---- writes ----
      prep.commit(tx);
      const actor = actorOf(s, me);
      const now = Timestamp.now();
      const restoreNo = (claim.restoreNo ?? 0) + 1;
      tx.update(claimRef(data.claimId), {
        status: "rejected",
        assignee: null,
        currentAssigneeIds: [],
        restoreNo,
        assignmentVersion: nextAssignmentVersion(claim),
        linkVersion: (claim.linkVersion ?? 1) + 1,
        cancelled: null,
        // The claim is live again: a stale cancel-time closedAt would make "ended N days ago" checks (deposit
        // link 180-day rule, retention) treat it as finished. It is set again when the claim really ends.
        closedAt: null,
        restoreInfo: { restoredAt: now, reason, fromStatus: claim.cancelled?.fromStatus ?? (claim.rejection ? "rejected" : null) },
        approvals: { dept: null, chair: null, finance: null },
        lastRestore: { by: actor, reason, at: now, previousCancel: claim.cancelled ?? null },
        updatedAt: FieldValue.serverTimestamp(),
      });
      writeEvent(tx, data.claimId, {
        type: "restored",
        round: claim.round,
        stage: null,
        actor,
        reason,
        fromStatus: "cancelled",
        toStatus: "rejected",
        details: { restoreNo: claim.restoreNo ?? 0, approvals: claim.approvals, rejection: claim.rejection, viewerIds: claim.viewerIds ?? [] },
      });
      writeAudit(tx, {
        action: "claim.restore",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `claims/${data.claimId}`,
        reason,
        details: { claimNo: claim.claimNo, round: claim.round, restoreNo },
      });
      enqueueMail(tx, {
        type: "claim_restored",
        claimId: data.claimId,
        to: [{ kind: "claimant", email: claim.claimant.email }],
        cc: [{ kind: "admins" }],
        data: { claimNo: claim.claimNo, round: claim.round, reason },
        dedupeKey: `claim_restored:${data.claimId}:${claim.round}:${restoreNo}`,
      }, { createOnly: true });
      return { status: "rejected" as const, restoreNo };
    });
  },
);

// ---------- adminRotateClaimLinks (10.3: linkVersion bump on admin request when a leak is suspected) ----------

export const adminRotateClaimLinksDef = defineCallable(
  {
    schema: z.object({
      claimId: z.string().min(1).max(128),
      reason: z.string().max(400),
      /** Mail fresh links (for what the claimant can do now) to the claimant's email. */
      sendLinks: z.boolean().default(true),
    }),
  },
  async (data, req) => {
    const reason = cleanReason(data.reason);
    const s = await requireStaff(req, { types: ["admin"] });
    return db.runTransaction(async (tx) => {
      const claim = await getClaimTx(tx, data.claimId);
      const me = await recheckStaffInTx(tx, s);
      const from = claim.linkVersion ?? 1;
      const linkVersion = from + 1;
      // ---- writes ----
      // Every claimant token (view/edit/cancel/deposit) carries the linkVersion it was minted with, so all
      // links issued so far stop working at once.
      tx.update(claimRef(data.claimId), { linkVersion, updatedAt: FieldValue.serverTimestamp() });
      const actor = actorOf(s, me);
      writeEvent(tx, data.claimId, {
        type: "note",
        round: claim.round,
        stage: null,
        actor,
        reason,
        fromStatus: claim.status,
        toStatus: claim.status,
        details: { kind: "links_rotated", fromLinkVersion: from, toLinkVersion: linkVersion, sentLinks: data.sendLinks },
      });
      writeAudit(tx, {
        action: "claim.rotate_links",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `claims/${data.claimId}`,
        reason,
        details: { claimNo: claim.claimNo, linkVersion, sentLinks: data.sendLinks },
      });
      const email = claim.claimant?.email;
      const mailed = data.sendLinks && !!email;
      if (mailed) {
        // Tokens are minted at send time from the current claim (new linkVersion).
        enqueueMail(tx, {
          type: "deposit_links_resend",
          claimId: data.claimId,
          to: [{ kind: "claimant", email }],
          data: { items: [{ claimId: data.claimId, claimNo: claim.claimNo, purposes: purposesFor(claim) }] },
        });
      }
      return { linkVersion, mailed };
    });
  },
);
