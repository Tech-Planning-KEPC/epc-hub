// Deployed entry points by session kind (design 9.10.2 F 2, "직책 진입점 목록"), and the session judgment marker.
//
// STAFF_ENTRYPOINTS: every callable that accepts a position-account (staff) session, i.e. runs the session judgment
// of 9.10.2 C (requireStaff). scripts/verify-live-judgment checks each of these is ACTIVE and that every revision
// receiving its traffic carries SESSION_JUDGMENT_VERSION >= the floor; nightlySweep compares their traffic with
// settings/liveRelease. NON_STAFF_ENTRYPOINTS: everything else lib/index.js exports — claimant (anonymous), link and
// sign-in callables that never take a staff session, plus scheduled jobs, triggers, task queues and internal HTTP
// functions. Together the two lists equal the exports of lib/index.js exactly (functions/test/lib/sessionJudgment.test.ts).

/**
 * 9.10.2 F 되돌리기 하한: marker of the session judgment (C) in this build. scripts/deploy.sh refuses a build without it
 * and writes the same value to the SESSION_JUDGMENT_VERSION environment variable (functions/.env.<projectId>); a
 * function that finds a DIFFERENT value refuses every call (lib/session.ts). Bump when C changes.
 */
export const SESSION_JUDGMENT_VERSION = 1;

export const STAFF_ENTRYPOINTS: readonly string[] = [
  "acknowledgeScanResult", "addNotifyEmail", "adminBulkChangeLoginIds", "adminBulkCreateAccounts",
  "adminChangeLoginId", "adminConfirmMailboxHandover", "adminCreateAccount", "adminDeactivate", "adminGetAccount",
  "adminGetDefaultPassword", "adminGetMailSettings", "adminGetOcrSettings", "adminListAccounts", "adminListCodes",
  "adminListMailJobs", "adminListNotifyEmails", "adminQuarantineAccount", "adminReactivateAccount", "adminReassign",
  "adminRejectQueued", "adminReleaseDevices", "adminRemoveLoginAlias", "adminRemoveNotifyEmail",
  "adminRestoreCancelledClaim", "adminRetryMailJob", "adminRevertMailSender", "adminRotateClaimLinks",
  "adminSendPasswordResetLink", "adminSetAccountStatus", "adminSetDefaultPassword", "adminSetPasswords",
  "adminUpdateMailSender", "adminUpdateOcrSettings", "adminUpsertCommittee", "adminUpsertDepartment", "approveClaim",
  "changePassword", "completeCredentialOp", "configureSignatureAi", "confirmMailSenderChange", "confirmNotDuplicate",
  "decidePasswordReset", "decideRegistration", "decideReleaseRequest", "deleteItemCode", "deleteMerchantAlias",
  "deleteMySignature", "exportCsv", "extractMySignature", "financeConfirmDeposit", "getClaimApprovalMode",
  "getClaimApprovalProofs", "getClaimApprovalResume", "getClaimContact", "getClaimRoundDiff",
  "getCommitteeDepartments", "getDuplicateCandidates", "getDuplicateComparison", "getMustChangeInfo", "getMyAccount",
  "getMyLoginAlias", "getMyRedirectStatus", "getReceiptUrl", "listAdminQueue", "listAuditLogs",
  "listCheckPendingClaims", "listClaimEvents", "listMerchantAliases", "listMyNotifyEmails", "listMySignatures",
  "listPayments", "listRedirectHistory", "listRegistrationRequests", "listReleaseRequests", "listRememberedDevices",
  "prepareClaimApproval", "prepareUnsignedClaimApproval", "rebindDevice", "recordVoidPhysicalStatus", "rejectClaim",
  "releaseDevices", "rememberDevice", "removeLoginAlias", "removeNotifyEmail", "resetAccounts", "resumeCredentialOp",
  "saveMySignature", "sendMustChangeCode", "sendPayment", "sendTestNotification", "setClaimApprovalMode",
  "setLeaderRedirect", "setMySignatureConsent", "startLoginAliasChange", "startLoginEmailCheck", "updateMyProfile",
  "upsertItemCode", "upsertMerchantAlias", "verifyLoginAliasChange", "verifyLoginEmailCheck", "verifyNotifyEmail",
  "voidPayment",
];

export const NON_STAFF_ENTRYPOINTS: readonly string[] = [
  "cancelClaim", "checkClaimantEligibility", "checkDraftDuplicates", "checkOwnDuplicates", "completePasswordReset",
  "completeRegistration", "completeSelfPasswordReset", "confirmDeposit", "createDraft", "createUploadSlot",
  "forgetDevice", "getClaimForEdit", "getClaimantPrefill", "getCredentialOpResult", "getDepositInfo",
  "getDraftAttachmentState", "getLoginEmail", "getLoginStage", "getMyClaim", "getMyReceiptUrl", "getPublicCodes",
  "listMyClaims", "releaseUploadSlot", "requestAccountRelease", "requestClaimLinks", "requestPasswordReset",
  "requestSelfPasswordReset", "resetProblemReportEmail", "resubmitClaim", "sendClaimantEmailCode",
  "sendRegistrationEmailCode", "setDraftPublicDevice", "setOcrConsent", "startClaimCancel", "startClaimRevision",
  "submitClaim", "submitProblemReport", "submitRegistration", "suggestReceiptFields", "updateRevisionFiles",
  "verifyClaimantEmail", "verifyRecoveryCode", "verifyRegistrationEmailCode", "verifySelfPasswordReset",
  // not callable: blocking / Firestore triggers, schedules, task queues, internal HTTP
  "beforeSignIn", "cleanupContinue", "cleanupJobs", "computeReceiptFingerprints", "dailyJobs", "mailRetry",
  "moveRedirectedClaims", "nightlySweep", "ocrInfer", "onMailEventCreated", "onMailJobCreated", "onOcrStatEventCreated",
  "redirectMoves", "returnRedirectedClaims", "signatureInfer", "weeklyJobs",
];
