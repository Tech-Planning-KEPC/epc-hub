// Raw callable handlers of the claimant module for tests (not exported from the functions entry point, so
// lib/index.js exports only deployable functions: entrypoints.ts lists every one of them).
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
