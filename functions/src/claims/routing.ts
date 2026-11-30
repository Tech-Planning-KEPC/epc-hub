// CONTRACT (owner: workflow module). Used by claimant submit/resubmit (claimant module).
// Pattern: prepare* does all transaction READS; the returned commit() does all WRITES. Callers must finish all
// their own reads before calling commit() (Firestore transactions require reads before writes).
import type { Transaction } from "firebase-admin/firestore";
import type { Assignee } from "../shared/types";

export interface DeptAssignmentContext {
  claimId: string;
  claimNo: string;
  round: number;
  isResubmit: boolean;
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
  /**
   * Performs writes: openAssignments +1 on the assigned account, mail events (approval request, or
   * unregistered-leader notice / chair notice per design 6.3, 7.1), and returns claim fields.
   */
  commit(tx: Transaction, ctx: DeptAssignmentContext): DeptAssignmentResult;
}

/**
 * Read department, committee, leader account, and redirect target (design 6.1, 6.3, 6.7 "제출" row).
 * The redirect in effect at this read is the one used.
 */
export async function prepareDeptAssignment(
  tx: Transaction,
  args: { committeeCode: string; departmentCode: string },
): Promise<DeptAssignmentPrep> {
  void tx;
  void args;
  throw new Error("prepareDeptAssignment: not implemented yet (workflow module)");
}
