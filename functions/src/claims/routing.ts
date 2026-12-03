// CONTRACT (owner: workflow module). Used by claimant submit/resubmit (claimant module).
// Pattern: prepare* does all transaction READS; the returned commit() does all WRITES. Callers must finish all
// their own reads before calling commit() (Firestore transactions require reads before writes).
import type { Transaction } from "firebase-admin/firestore";
import type { Assignee, Committee, Department, UserAccount } from "../shared/types";
import { pacificDate } from "../shared/time";
import { db } from "../lib/firebase";
import { enqueueMail } from "../lib/mailEvents";
import { readProcessableTx } from "../accounts/processable";
import { accountRecipient, incOpen, isActiveUser, newAssignee, orgIsActive, orgUsable, userRef } from "./common";
import { countRedirected, redirectInEffect, redirectKindOf } from "./redirect";

export interface DeptAssignmentContext {
  claimId: string;
  claimNo: string;
  round: number;
  isResubmit: boolean;
  previousAssigneeId?: string | null;
  committeeName: string;
  departmentName: string;
  totalCents: number;
  claimantName: string;
}

export interface DeptAssignmentResult {
  /** Fields to write on the claim document. */
  assignee: Assignee;
  currentAssigneeIds: string[];
  viewerIds: string[];
}

export interface DeptAssignmentPrep {
  /** Department/committee are active and claimable (callers reject otherwise with reason "department_closed"). */
  departmentOk: boolean;
  /** How the claim will be assigned (informational; useful for tests and logs). */
  mode?: "leader" | "redirect" | "waiting";
  /**
   * Updates the previous and new assignment totals, creates mail events (approval request, or
   * unregistered-leader notice / chair notice per design 6.3, 7.1), and returns claim fields.
   */
  commit(tx: Transaction, ctx: DeptAssignmentContext): DeptAssignmentResult;
}

const unregisteredLeaderKey = (deptCode: string, day: string) => `unregistered_leader:${deptCode}:${day}`;
const mailEventIdOf = (key: string) => key.replace(/[\/]/g, "_");

/**
 * Read department, committee, leader account, and redirect target (design 6.1, 6.3, 6.7 "제출" row).
 * The redirect in effect at this read is the one used.
 */
export async function prepareDeptAssignment(
  tx: Transaction,
  args: { committeeCode: string; departmentCode: string },
): Promise<DeptAssignmentPrep> {
  const [dSnap, cSnap] = await Promise.all([
    tx.get(db.doc(`departments/${args.departmentCode}`)),
    tx.get(db.doc(`committees/${args.committeeCode}`)),
  ]);
  const dept = dSnap.data() as Department | undefined;
  const committee = cSnap.data() as Committee | undefined;
  const departmentOk =
    !!dept &&
    !!committee &&
    dept.committeeCode === args.committeeCode &&
    orgUsable(dept) &&
    orgUsable(committee) &&
    !!dept.leaderId;
  if (!departmentOk || !dept || !committee || !dept.leaderId) {
    return {
      departmentOk: false,
      commit() {
        throw new Error("prepareDeptAssignment: department is not open for claims");
      },
    };
  }

  const leaderId = dept.leaderId;
  const chairId = committee.chairId ?? null;
  const nowMs = Date.now();
  const r = dept.redirect;
  const useRedirect = redirectInEffect(r, nowMs) && r.toId !== leaderId;
  const [leaderCheck, chairSnap, redirectReads] = await Promise.all([
    readProcessableTx(tx, leaderId),
    chairId ? tx.get(userRef(chairId)) : Promise.resolve(null),
    useRedirect
      ? Promise.all([tx.get(db.doc(`departments/${r!.toDeptCode}`)), readProcessableTx(tx, r!.toId)])
      : Promise.resolve(null),
  ]);
  const leader = leaderCheck.user ?? undefined;
  const chair = (chairSnap?.data() as UserAccount | undefined) ?? undefined;
  if (!leader) {
    return {
      departmentOk: false,
      commit() {
        throw new Error("prepareDeptAssignment: leader account missing");
      },
    };
  }

  // 9.14.10 C/F: a redirect in effect (vacancy or delegation, 끝나는 날 not passed) to a processable leader of another
  // open department of the same committee routes the claim to that leader, whatever the original leader's state.
  // Otherwise the claim goes to (or waits on) the original leader account.
  let target: UserAccount | undefined;
  let mode: "leader" | "redirect" | "waiting" = "leader";
  let pendingNoticeExists = false;
  const day = pacificDate(new Date(nowMs));
  if (redirectReads) {
    const [tdSnap, tCheck] = redirectReads;
    const td = tdSnap.data() as Department | undefined;
    if (td && td.committeeCode === dept.committeeCode && td.leaderId === r!.toId && orgIsActive(td) && tCheck.processable && tCheck.user) {
      target = tCheck.user;
      mode = "redirect";
    }
  }
  // Approval mail only to someone who can process (9.14.10 C). An active leader that cannot process yet (forced
  // password change) still gets the claim, without mail; an inactive leader makes it wait (chair notice, 6.3).
  const leaderMail = leaderCheck.processable;
  if (mode !== "redirect" && !isActiveUser(leader)) {
    mode = "waiting";
    // Daily per department+Pacific date (7.1). enqueueMail with a dedupeKey overwrites, so check first.
    const ev = await tx.get(db.doc(`mailEvents/${mailEventIdOf(unregisteredLeaderKey(dept.code, day))}`));
    pendingNoticeExists = ev.exists;
  }

  return {
    departmentOk: true,
    mode,
    commit(tx2: Transaction, ctx: DeptAssignmentContext): DeptAssignmentResult {
      const assignedTo = mode === "redirect" ? target! : leader!;
      const assignee: Assignee = newAssignee("dept", assignedTo.accountId, {
        via: mode === "redirect" ? "redirect" : "normal",
        redirectedFrom:
          mode === "redirect" ? { deptCode: dept.code, accountId: leaderId, redirectVersion: dept.redirectVersion ?? 0 } : null,
      });
      const changed = ctx.previousAssigneeId !== assignedTo.accountId;
      if (changed) {
        incOpen(tx2, ctx.previousAssigneeId, -1);
        incOpen(tx2, assignedTo.accountId, 1);
      }
      // Redirect history: claims routed through the redirect count toward its period (6.3 이력의 건수).
      if (mode === "redirect") countRedirected(tx2, dept, "routedCount");

      if (mode === "waiting") {
        if (!pendingNoticeExists) {
          enqueueMail(tx2, {
            type: "unregistered_leader_pending",
            claimId: ctx.claimId,
            to: isActiveUser(chair) ? [accountRecipient(chair)] : [{ kind: "ops" }],
            cc: [{ kind: "admins" }],
            data: {
              departmentName: dept.name,
              deptCode: dept.code,
              // Claims now waiting on the leader account, including this one.
              count: (leader!.openAssignments ?? 0) + (changed ? 1 : 0),
            },
            dedupeKey: unregisteredLeaderKey(dept.code, day),
          });
        }
      } else if (mode === "redirect" || leaderMail) {
        enqueueMail(tx2, {
          type: "approval_request",
          claimId: ctx.claimId,
          to: [accountRecipient(assignedTo)],
          data: {
            claimNo: ctx.claimNo,
            stage: "dept",
            round: ctx.round,
            departmentName: ctx.departmentName,
            committeeName: ctx.committeeName,
            totalCents: ctx.totalCents,
            claimantName: ctx.claimantName,
            isResubmit: ctx.isResubmit,
            ...(mode === "redirect" ? { redirectedFromDeptName: dept.name, redirectKind: redirectKindOf(r) } : {}),
          },
        });
      }

      const viewerIds = [leaderId, assignedTo.accountId, chairId].filter(
        (x, i, a): x is string => !!x && a.indexOf(x) === i,
      );
      return { assignee, currentAssigneeIds: [assignedTo.accountId], viewerIds };
    },
  };
}
