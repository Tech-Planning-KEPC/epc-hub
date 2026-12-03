// claimant module: every Cloud Function of this module (design.md 11 청구자 rows).
// Handlers are exported too (…Handler) so tests can call them with a fake request.
import { createDraftDef } from "./drafts";
import { forgetDeviceDef, sendClaimantEmailCodeDef, setDraftPublicDeviceDef, verifyClaimantEmailDef } from "./email";
import { createUploadSlotDef, releaseUploadSlotDef, updateRevisionFilesDef, getDraftAttachmentStateDef } from "./slots";
import { checkClaimantEligibilityDef } from "./eligibility";
import { checkDraftDuplicatesDef } from "./draftDuplicates";
import { submitClaimDef } from "./submit";
import { getMyClaimDef, getMyReceiptUrlDef } from "./view";
import { getClaimForEditDef, startClaimCancelDef, startClaimRevisionDef } from "./revision";
import { resubmitClaimDef } from "./resubmit";
import { cancelClaimDef } from "./cancel";
import { requestClaimLinksDef } from "./links";
import { listMyClaimsDef } from "./list";
import { resetProblemReportEmailDef, submitProblemReportDef } from "./problemReport";
import { getClaimantPrefillDef } from "./prefill";

export const createDraft = createDraftDef.fn;
export const sendClaimantEmailCode = sendClaimantEmailCodeDef.fn;
export const verifyClaimantEmail = verifyClaimantEmailDef.fn;
export const forgetDevice = forgetDeviceDef.fn;
export const setDraftPublicDevice = setDraftPublicDeviceDef.fn;
export const getDraftAttachmentState = getDraftAttachmentStateDef.fn;
export const createUploadSlot = createUploadSlotDef.fn;
export const releaseUploadSlot = releaseUploadSlotDef.fn;
export const updateRevisionFiles = updateRevisionFilesDef.fn;
export const checkClaimantEligibility = checkClaimantEligibilityDef.fn;
export const checkDraftDuplicates = checkDraftDuplicatesDef.fn;
export const submitProblemReport = submitProblemReportDef.fn;
export const resetProblemReportEmail = resetProblemReportEmailDef.fn;
export const submitClaim = submitClaimDef.fn;
export const getMyClaim = getMyClaimDef.fn;
export const getMyReceiptUrl = getMyReceiptUrlDef.fn;
export const startClaimRevision = startClaimRevisionDef.fn;
export const startClaimCancel = startClaimCancelDef.fn;
export const getClaimForEdit = getClaimForEditDef.fn;
export const resubmitClaim = resubmitClaimDef.fn;
export const cancelClaim = cancelClaimDef.fn;
export const requestClaimLinks = requestClaimLinksDef.fn;
export const listMyClaims = listMyClaimsDef.fn;
export const getClaimantPrefill = getClaimantPrefillDef.fn;

export const handlers = {
  createDraft: createDraftDef.handler,
  sendClaimantEmailCode: sendClaimantEmailCodeDef.handler,
  verifyClaimantEmail: verifyClaimantEmailDef.handler,
  forgetDevice: forgetDeviceDef.handler,
  setDraftPublicDevice: setDraftPublicDeviceDef.handler,
  getDraftAttachmentState: getDraftAttachmentStateDef.handler,
  createUploadSlot: createUploadSlotDef.handler,
  releaseUploadSlot: releaseUploadSlotDef.handler,
  updateRevisionFiles: updateRevisionFilesDef.handler,
  checkClaimantEligibility: checkClaimantEligibilityDef.handler,
  checkDraftDuplicates: checkDraftDuplicatesDef.handler,
  submitClaim: submitClaimDef.handler,
  submitProblemReport: submitProblemReportDef.handler,
  resetProblemReportEmail: resetProblemReportEmailDef.handler,
  getMyClaim: getMyClaimDef.handler,
  getMyReceiptUrl: getMyReceiptUrlDef.handler,
  startClaimRevision: startClaimRevisionDef.handler,
  startClaimCancel: startClaimCancelDef.handler,
  getClaimForEdit: getClaimForEditDef.handler,
  resubmitClaim: resubmitClaimDef.handler,
  cancelClaim: cancelClaimDef.handler,
  requestClaimLinks: requestClaimLinksDef.handler,
  listMyClaims: listMyClaimsDef.handler,
  getClaimantPrefill: getClaimantPrefillDef.handler,
};
