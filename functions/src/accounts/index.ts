// accounts module: export every Cloud Function of this module from here (names per design.md ch.11).
import { getMyAccountDef, getLoginEmailDef, getLoginStageDef } from "./login";
import { startLoginEmailCheckDef, verifyLoginEmailCheckDef } from "./loginMail";
import { adminBulkChangeLoginIdsDef, adminChangeLoginIdDef, adminConfirmMailboxHandoverDef } from "./loginIdAdmin";
import {
  decideRegistrationDef,
  listRegistrationRequestsDef,
  sendRegistrationEmailCodeDef,
  submitRegistrationDef,
  verifyRegistrationEmailCodeDef,
} from "./registration";
import { decideReleaseRequestDef, listReleaseRequestsDef, requestAccountReleaseDef } from "./releaseRequests";
import {
  changePasswordDef,
  completeCredentialOpDef,
  completePasswordResetDef,
  completeRegistrationDef,
  getCredentialOpResultDef,
  resumeCredentialOpDef,
} from "./credentialFns";
import { adminSendPasswordResetLinkDef, decidePasswordResetDef, requestPasswordResetDef, verifyRecoveryCodeDef } from "./passwordReset";
import {
  addNotifyEmailDef,
  adminListNotifyEmailsDef,
  adminRemoveNotifyEmailDef,
  listMyNotifyEmailsDef,
  removeNotifyEmailDef,
  sendTestNotificationDef,
  updateMyProfileDef,
  verifyNotifyEmailDef,
} from "./profile";
import {
  adminBulkCreateAccountsDef,
  adminCreateAccountDef,
  adminGetAccountDef,
  adminListAccountsDef,
  listAuditLogsDef,
} from "./admin";
import {
  adminQuarantineAccountDef,
  adminReactivateAccountDef,
  adminSetAccountStatusDef,
} from "./lifecycle";
import { resetAccountsDef } from "./reset";

// login
export const getMyAccount = getMyAccountDef.fn;
export const getLoginEmail = getLoginEmailDef.fn;
export const getLoginStage = getLoginStageDef.fn; // 9.14.4 (initialLogin / verifyInitialLogin removed)
export { beforeSignIn } from "./login";

// registration (9.14.4, 9.14.9; resendRegistrationLink -> decideRegistration {decision: "resend"})
export const sendRegistrationEmailCode = sendRegistrationEmailCodeDef.fn;
export const verifyRegistrationEmailCode = verifyRegistrationEmailCodeDef.fn;
export const submitRegistration = submitRegistrationDef.fn;
export const decideRegistration = decideRegistrationDef.fn;
export const listRegistrationRequests = listRegistrationRequestsDef.fn;
export const requestAccountRelease = requestAccountReleaseDef.fn;
export const decideReleaseRequest = decideReleaseRequestDef.fn;
export const listReleaseRequests = listReleaseRequestsDef.fn;

// credential ops (9.11)
export const completeRegistration = completeRegistrationDef.fn;
export const changePassword = changePasswordDef.fn;
export const completePasswordReset = completePasswordResetDef.fn;
export const completeCredentialOp = completeCredentialOpDef.fn;
export const resumeCredentialOp = resumeCredentialOpDef.fn;
export const getCredentialOpResult = getCredentialOpResultDef.fn;

// 로그인 기기 기억 (9.10.2, 1.26)
import { adminReleaseDevicesDef, listRememberedDevicesDef, rebindDeviceDef, releaseDevicesDef, rememberDeviceDef } from "./rememberFns";
export const rememberDevice = rememberDeviceDef.fn;
export const rebindDevice = rebindDeviceDef.fn;
export const releaseDevices = releaseDevicesDef.fn;
export const listRememberedDevices = listRememberedDevicesDef.fn;
export const adminReleaseDevices = adminReleaseDevicesDef.fn;

// password reset (9.7)
export const requestPasswordReset = requestPasswordResetDef.fn;
export const decidePasswordReset = decidePasswordResetDef.fn;
export const verifyRecoveryCode = verifyRecoveryCodeDef.fn;
export const adminSendPasswordResetLink = adminSendPasswordResetLinkDef.fn;

// profile and notify emails (9.6, 9.8)
export const updateMyProfile = updateMyProfileDef.fn;
export const listMyNotifyEmails = listMyNotifyEmailsDef.fn;
export const addNotifyEmail = addNotifyEmailDef.fn;
export const verifyNotifyEmail = verifyNotifyEmailDef.fn;
export const removeNotifyEmail = removeNotifyEmailDef.fn;
export const sendTestNotification = sendTestNotificationDef.fn;
export const adminListNotifyEmails = adminListNotifyEmailsDef.fn;
export const adminRemoveNotifyEmail = adminRemoveNotifyEmailDef.fn;

// login ids and login mail (9.2, 9.13)
export const startLoginEmailCheck = startLoginEmailCheckDef.fn;
export const verifyLoginEmailCheck = verifyLoginEmailCheckDef.fn;
export const adminConfirmMailboxHandover = adminConfirmMailboxHandoverDef.fn;
export const adminChangeLoginId = adminChangeLoginIdDef.fn;
export const adminBulkChangeLoginIds = adminBulkChangeLoginIdsDef.fn;

// admin account management
export const adminBulkCreateAccounts = adminBulkCreateAccountsDef.fn;
export const adminCreateAccount = adminCreateAccountDef.fn;
export const adminListAccounts = adminListAccountsDef.fn;
export const adminGetAccount = adminGetAccountDef.fn;
export const listAuditLogs = listAuditLogsDef.fn;
export const resetAccounts = resetAccountsDef.fn; // 9.14.3 초기화 (admin / chair)
export const adminQuarantineAccount = adminQuarantineAccountDef.fn;
export const adminSetAccountStatus = adminSetAccountStatusDef.fn;
export const adminReactivateAccount = adminReactivateAccountDef.fn;

// scheduled (9.11 정리)

// self password reset by personal email (9.14.8) and the holder's login alias (9.14.7)
export {
  requestSelfPasswordReset,
  verifySelfPasswordReset,
  completeSelfPasswordReset,
  getMyLoginAlias,
  startLoginAliasChange,
  verifyLoginAliasChange,
  removeLoginAlias,
  adminRemoveLoginAlias,
} from "./selfResetFns";

// default password, admin-set passwords and the forced change (9.14.2, 9.14.10 A/H)
import { adminGetDefaultPasswordDef, adminSetDefaultPasswordDef, adminSetPasswordsDef } from "./adminPasswords";
import { getMustChangeInfoDef, sendMustChangeCodeDef } from "./mustChangeFlow";
export const adminGetDefaultPassword = adminGetDefaultPasswordDef.fn;
export const adminSetDefaultPassword = adminSetDefaultPasswordDef.fn;
export const adminSetPasswords = adminSetPasswordsDef.fn;
export const getMustChangeInfo = getMustChangeInfoDef.fn;
export const sendMustChangeCode = sendMustChangeCodeDef.fn;
