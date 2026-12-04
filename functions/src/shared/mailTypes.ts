// Mail event types (design.md 7.1). Producers enqueue with lib/mailEvents.enqueueMail({ type, ... });
// the mail module renders one template per type and builds claimant links at send time (never stored).
// `data` fields listed per type are what producers must provide (plus claimId/paymentId on the event).
//
// Links in mail:
//  - Claimant links (view/edit/cancel/deposit) are minted by the mail module at send time from the claim/payment
//    docs (current round, linkVersion, paymentId) using lib/links.signToken. Producers pass nothing.
//  - One-time account links (registration complete, password reset, mail-sender confirm) are passed as
//    data.link = { purpose, path, ttlDays, payload } (see OneTimeLinkSpec). The mail module signs
//    { p: purpose, exp, ...payload } at send time. The payload must make the token verifiable against current
//    state (e.g. accountId + registrationRequestNo) so that a reissue invalidates older links. Never put a
//    token string itself in mailEvents.

export const MAIL_TYPES = {
  // claimant
  claimant_email_code:
    "data: { code, minutes } — to: address. Code mail for email verification (claimant). The mail module removes data.code from the event after the job is sent.",
  claim_received: "to: claimant. data: { claimNo, totalCents, departmentName }. Links: view.",
  claim_rejected:
    "to: claimant; cc: accounts that processed earlier stages (cc template has NO claimant links). data: { claimNo, round, stage, reason, departmentName, totalCents }. Links: view+edit+cancel if canRevise(round), else view+cancel.",
  claim_reject_reminder_30: "to: claimant. data: { claimNo, round }. Links: view+edit+cancel.",
  claim_autocancel_warning_83: "to: claimant. data: { claimNo, round }. Links: view+edit+cancel.",
  claim_cancelled: "to: claimant. data: { claimNo, by: 'claimant'|'auto', reason? }. Links: view.",
  approved_claim_withdrawn: "to: the actual approving account and holder round. No links.",
  approved_claim_resubmitted: "to: the actual approving account and holder round. No links.",
  claim_restored: "to: claimant; cc: admins. data: { claimNo, round, reason }. Links: view+edit+cancel.",
  check_sent: "to: claimant. data: { checkNumber, totalCents, claimNos[], delivery }. Links: view+deposit (paymentId).",
  deposit_reminder: "to: claimant. data: { checkNumber, totalCents, claimNos[], reminderNo }. Links: view+deposit. dedupeKey: deposit_reminder:{paymentId}:{n}.",
  deposit_links_resend: "to: claimant. Built by requestClaimLinks; data: { items: [{claimId, claimNo, purposes[]}] }.",
  deposited: "to: claimant. data: { checkNumber, claimNos[] }.",
  payment_void: "to: claimant. data: { checkNumber, claimNos[], reason }.",

  signature_mode_changed: "Approval signature mode changed. data: { previousMode, mode, generation, changedAtMs, reason }.",
  signature_outage_reminder: "Active signature outage summary. data: { generation, days, unsignedApprovals }.",
  problem_report: "Internal problem report. data: { reportId, destinationVersion, expiresAt }. Load body at send time.",

  // approvers
  approval_request:
    "to: assigned account. data: { claimNo, stage, round, departmentName, committeeName, totalCents, claimantName, redirectedFromDeptName?, isResubmit }. Recheck before send: still assigned to that account at that stage and holderRound unchanged.",
  finance_review_request: "to: role finance. data: { claimNo, departmentName, totalCents }.",
  chair_unavailable: "to: admins + ops. data: { claimNo, committeeName }. Chair account not active when assigned.",
  admin_queue_entered: "to: admins + ops. data: { claimNo, committeeName } (Q25).",
  unregistered_leader_pending:
    "to: committee chair; cc: admins. data: { departmentName, deptCode, count }. dedupeKey: unregistered_leader:{deptCode}:{pacificDate}.",
  redirect_changed:
    "to: target leader (+ original leader on delegation release); cc: chair. data: { departmentName, targetDepartmentName, action: 'set'|'cleared'|'auto_cleared'|'expired'|'target_unavailable', reason?, kind?: 'vacancy'|'delegation', endsOn?, moveExisting?, returnMoved? }.",
  redirect_delegated:
    "9.14.1: to: original (active) leader. data: { departmentName, targetDepartmentName, kind: 'delegation', endsOn|null, moveExisting, reason }.",
  redirect_target_unavailable:
    "9.14.10 F: to: chair (fallback admins); cc: admins. data: { departmentName, deptCode, targetDepartmentName }. Target and original both cannot process after auto-release.",
  reassigned: "to: new account; cc: admins. data: { claimNo, stage, reason }.",
  stale_approval_reminder: "to: assigned account. data: { claimNo, days }.",
  check_pending_overdue: "to: role finance. data: { count }.",
  unpaid_checks_weekly: "to: role finance (fallback ops). data: { items: [{checkNumber, claimNos[], sentOn}] }.",

  // accounts
  registration_request: "to: approver (chair for dept accounts, else admins). data: { accountId, label, holderName }.",
  registration_approved: "to: address (9.14.10 B: one event per address, the account email and the personal email; one when equal; reactivation: the picked notify email). data.link: { purpose: 'register_complete', path: PATHS.registerComplete, ttlDays: 3, payload: { a: accountId, q: requestId, n: registrationRequestNo, r: holderRound, e: epoch, g: approvalGen, k: 'a'|'p' } }. Rechecked before send (request approved, same approvalGen, before completeBy).",
  registration_rejected: "to: address. data: { accountId, reason }.",
  registration_completed: "to: admins (+ chair for dept). data: { accountId, label, holderName }.",
  registration_escalated: "to: admins; cc: original approver. data: { accountId, kind: 'registration'|'password_reset' }.",
  password_reset_request: "to: approver. data: { accountId }.",
  password_reset_link: "to: address. data.link: { purpose: 'password_reset', path: PATHS.passwordComplete, ttlDays, payload }.",
  reset_blocked_pending: "to: account holder; cc: admins. data: { accountId, openCount }. dedupeKey: reset_blocked:{accountId}:{pacificDate}.",
  notify_email_code:
    "to: address. data: { code, minutes, accountId?, purpose?: 'notify'|'registration'|'recovery' } (recovery = password-reset recovery code, 9.7). The mail module removes data.code from the event after the job is sent.",
  leader_account_reset:
    "to: committee chair account (fallback admins). data: { accountId, label, departmentCode }. 9.4 step 3: the dept leader account was reset and is unregistered.",
  notify_email_removed: "to: address. data: { accountId, by: 'self'|'admin', cause?: 'reset' } (reset: '알림 수신이 종료되었습니다').",
  notify_test: "to: account. data: { accountId }.",
  initial_login_code:
    "SECURITY (7.1): to: address = the login id recorded in initialLoginChallenges (fixed, no fallback). data: { code, minutes, challengeId, accountId, label }. Rechecked before send (current/pending/unexpired, login id version, holder round, registration policy); data.code is scrubbed when done.",
  login_email_recheck_code:
    "SECURITY (7.1): to: address = the current login id recorded in loginEmailChecks. data: { code, minutes, checkId, accountId }. Rechecked before send; data.code is scrubbed when done.",
  registration_cancelled:
    "to: applicant's verified personal address(es) and/or approver. data: { accountId, label, cause: 'login_id_changed', audience: 'applicant'|'approver' } (9.13).",
  initial_login_expired: "to: admins. data: { accountIds[] }.",
  credential_op_stuck: "to: admins (fallback ops). data: { count }.",
  last_finance_quarantined: "to: admins + ops. data: { openWork }.",
  // 9.14.3 / 9.14.10 C·D account reset (accounts/reset.ts)
  account_reset_pending_claims:
    "to: committee chair account if processable (fallback admins). data: { accountId, label, departmentCode, openCount }. A dept leader account was reset; N unprocessed claims stay on it.",
  chair_reset_notice: "to: admins. data: { chairAccountId, chairLabel, accountId, label } (a chair reset a dept leader account; monitoring).",
  last_finance_reset: "to: admins + ops. data: { accountId, openWork } (the last processable finance account was reset).",
  reset_notify_ended:
    "to: address (previous holder's notify / personal emails). data: { accountId, label }. '알림 수신이 종료되었습니다'. The event carries scrubAddresses; addresses are removed from the event and its jobs when done or after 7 days (mail/scrub.ts).",
  chair_reset_redirect_watch:
    "to: admins. data: { committeeCode, date, chairAccountId, toAccountId, departmentCodes[] } (9.14.10 D 감시: departments a chair reset were redirected to one leader the same day). dedupeKey: chair_reset_redirect_watch:{committee}:{date}:{toAccountId}.",

  // operations
  mail_sender_test: "to: address (requesting admin's notify email). Uses PENDING sender. data.link: { purpose: 'mail_sender_confirm', path: PATHS.adminMailConfirm, ttlDays: 1/48, payload: { changeId, accountId, baseVersion } }.",
  mail_failures_summary: "to: admins + ops. data: { count }.",
  mail_daily_volume_warning: "to: admins. data: { count }.",
  job_failed:
    "to: admins + ops. data: { job, error }. Also used for auth alerts: job = 'auth_email_mismatch:<id>' | 'auth_email_mismatch_last_admin:<id>' (ask operator to run recover-admin now) | 'auth_unknown_users' | 'cleanupAuthAccounts'.",
  // 9.14.8 self password reset, 9.14.7 login alias (accounts/selfReset.ts, accounts/aliasChange.ts)
  self_reset_code:
    "SECURITY: to: address = the account's valid login alias only. data: { code, minutes, accountId, requestId }. Code for the self password reset; data.code must be scrubbed when done.",
  self_reset_done: "to: address(es) = account email (login id) + login alias. data: { accountId, label }. '비밀번호가 바뀌었습니다'.",
  login_alias_code: "to: address (the new login alias). data: { code, minutes, accountId }. data.code must be scrubbed when done.",
  login_alias_changed: "to: address (old or new login alias). data: { accountId, change: 'added'|'replaced'|'removed', by: 'self'|'admin' }.",
  // 9.14.2 / 9.14.10 A admin-set passwords (accounts/adminPasswords.ts, accounts/mustChangeFlow.ts)
  admin_password_set: "to: account (holder's verified notify emails). data: { accountId, label }. '관리자가 비밀번호를 바꿨습니다'. Never the password.",
  must_change_code:
    "SECURITY: to: address = the account's valid login alias only. data: { code, minutes, accountId }. Holder proof for finishing an admin-set password; data.code must be scrubbed when done.",
  // 9.14.4 / 9.14.9 new registration and release requests (accounts/registration.ts, accounts/releaseRequests.ts)
  registration_received:
    "to: address = the account email (login id). data: { accountId, label, applicantName }. '이 계정에 등록 신청이 접수되었습니다(신청자 이름)'. Applicant name only (no member no, phone, personal email).",
  registration_done: "to: address(es) = the account email and the personal email frozen at approval. data: { accountId, label }. '등록이 끝났습니다'.",
  registration_reapply:
    "to: address (applicant of a request voided by the 1.19 migration). data: { accountId, label }. '새 방식으로 다시 신청해 주세요' (scripts/migrate-registration-1-19.ts).",
  release_request:
    "to: approver of the conflicting account (chair for dept accounts, else admins). data: { targetAccountId, targetLabel, forLabel }. '○○ 계정의 초기화 요청이 왔습니다(□□ 등록을 위해)'.",
  release_request_result: "to: address (the requester's verified personal email). data: { result: 'released'|'refused'|'primary' }. Short public wording only.",
} as const;

export type MailType = keyof typeof MAIL_TYPES;

export interface OneTimeLinkSpec {
  purpose: string;
  path: string;
  ttlDays: number;
  payload: Record<string, string | number>;
}
