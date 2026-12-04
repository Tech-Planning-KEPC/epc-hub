// claims (workflow) module: approvals, redirects, admin queue/reassign/restore, approver read functions.
// Tests import the `*Def` objects from the files directly and call `.handler`.
import { approveClaimDef, rejectClaimDef } from "./approve";
import { getCommitteeDepartmentsDef, listRedirectHistoryDef, setLeaderRedirectDef } from "./redirect";
import {
  adminReassignDef,
  adminRejectQueuedDef,
  adminRestoreCancelledClaimDef,
  adminRotateClaimLinksDef,
  listAdminQueueDef,
} from "./admin";
import { getClaimContactDef, getClaimRoundDiffDef, getReceiptUrlDef, listClaimEventsDef } from "./read";

export const approveClaim = approveClaimDef.fn;
export const rejectClaim = rejectClaimDef.fn;
export const setLeaderRedirect = setLeaderRedirectDef.fn;
export const getCommitteeDepartments = getCommitteeDepartmentsDef.fn;
export const adminReassign = adminReassignDef.fn;
export const listAdminQueue = listAdminQueueDef.fn;
export const adminRejectQueued = adminRejectQueuedDef.fn;
export const adminRestoreCancelledClaim = adminRestoreCancelledClaimDef.fn;
export const adminRotateClaimLinks = adminRotateClaimLinksDef.fn;
export const listRedirectHistory = listRedirectHistoryDef.fn;
export const listClaimEvents = listClaimEventsDef.fn;
export const getReceiptUrl = getReceiptUrlDef.fn;
export const getClaimRoundDiff = getClaimRoundDiffDef.fn;
export const getClaimContact = getClaimContactDef.fn;
export { moveRedirectedClaims, redirectMoves } from "./redirect";

// 9.14.1 temporary delegation: original holder's notice, return worker after release.
export { returnRedirectedClaims } from "./redirect";
import { getMyRedirectStatusDef } from "./redirect";
export const getMyRedirectStatus = getMyRedirectStatusDef.fn;

import { getClaimApprovalResumeDef, prepareClaimApprovalDef, prepareUnsignedClaimApprovalDef } from "../signatures/approval";
import { getClaimApprovalProofsDef } from "../signatures/proofs";
import { getClaimApprovalModeDef, setClaimApprovalModeDef } from "../signatures/mode";
export const getClaimApprovalResume = getClaimApprovalResumeDef.fn;
export const prepareClaimApproval = prepareClaimApprovalDef.fn;
export const prepareUnsignedClaimApproval = prepareUnsignedClaimApprovalDef.fn;
export const getClaimApprovalProofs = getClaimApprovalProofsDef.fn;
export const getClaimApprovalMode = getClaimApprovalModeDef.fn;
export const setClaimApprovalMode = setClaimApprovalModeDef.fn;
