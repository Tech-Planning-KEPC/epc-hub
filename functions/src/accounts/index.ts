// accounts module: export every Cloud Function of this module from here (names per design.md ch.11).
import { getMyAccountDef, getLoginEmailDef, initialLoginDef, verifyInitialLoginDef } from "./login";
import { startLoginEmailCheckDef, verifyLoginEmailCheckDef } from "./loginMail";
import { adminBulkChangeLoginIdsDef, adminChangeLoginIdDef, adminConfirmMailboxHandoverDef } from "./loginIdAdmin";
import {
  decideRegistrationDef,
  listRegistrationRequestsDef,
  resendRegistrationLinkDef,
  sendRegistrationEmailCodeDef,
  submitRegistrationDef,
  verifyRegistrationEmailDef,
} from "./registration";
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
  adminReissueRegistrationDef,
  listAuditLogsDef,
} from "./admin";
import {
  adminBulkResetAccountsDef,
  adminQuarantineAccountDef,
  adminReactivateAccountDef,
  adminResetAccountDef,
  adminSetAccountStatusDef,
} from "./lifecycle";

// login
export const getMyAccount = getMyAccountDef.fn;
export const getLoginEmail = getLoginEmailDef.fn;
export const initialLogin = initialLoginDef.fn;
export const verifyInitialLogin = verifyInitialLoginDef.fn;
export { beforeSignIn } from "./login";

// registration (9.5)
export const sendRegistrationEmailCode = sendRegistrationEmailCodeDef.fn;
export const verifyRegistrationEmail = verifyRegistrationEmailDef.fn;
export const submitRegistration = submitRegistrationDef.fn;
export const decideRegistration = decideRegistrationDef.fn;
export const listRegistrationRequests = listRegistrationRequestsDef.fn;
export const resendRegistrationLink = resendRegistrationLinkDef.fn;

// credential ops (9.11)
export const completeRegistration = completeRegistrationDef.fn;
export const changePassword = changePasswordDef.fn;
export const completePasswordReset = completePasswordResetDef.fn;
export const completeCredentialOp = completeCredentialOpDef.fn;
export const resumeCredentialOp = resumeCredentialOpDef.fn;
export const getCredentialOpResult = getCredentialOpResultDef.fn;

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
export const adminReissueRegistration = adminReissueRegistrationDef.fn;
export const listAuditLogs = listAuditLogsDef.fn;
export const adminResetAccount = adminResetAccountDef.fn;
export const adminBulkResetAccounts = adminBulkResetAccountsDef.fn;
export const adminQuarantineAccount = adminQuarantineAccountDef.fn;
export const adminSetAccountStatus = adminSetAccountStatusDef.fn;
export const adminReactivateAccount = adminReactivateAccountDef.fn;

// scheduled (9.11 정리)
export { cleanupAuthAccounts, cleanupAnonymousUsers } from "./cleanup";
