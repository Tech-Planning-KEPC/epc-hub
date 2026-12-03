// Web paths used by mail links and screens. Tokens go in the URL fragment (#t=...) so they are not sent to
// the server or in Referer headers; the page removes them from the address bar right after reading (10.3).
export const PATHS = {
  home: "/",
  problemReport: "/report",
  claimNew: "/claim/new",
  claimView: "/claim/view", // #t=<view token>
  claimEdit: "/claim/edit", // #t=<edit token>
  claimCancel: "/claim/cancel", // #t=<cancel token>
  claimDeposit: "/claim/deposit", // #t=<deposit token>
  login: "/login",
  initialLogin: "/login/initial",
  register: "/register", // registration form (after initial login)
  registerComplete: "/register/complete", // #t=<one-time token>
  passwordForgot: "/password/forgot",
  passwordComplete: "/password/complete", // #t=<one-time token>
  me: "/me",
  approverQueue: "/app",
  approverHistory: "/app/history",
  approverClaim: (claimId: string) => `/app/claims/${encodeURIComponent(claimId)}`,
  approverPrint: (claimId: string) => `/app/claims/${encodeURIComponent(claimId)}/print`,
  committeeDepartments: "/app/committee",
  registrations: "/app/registrations",
  financePayments: "/finance/payments",
  financeCsv: "/finance/csv",
  financeCodes: "/finance/codes",
  financeAliases: "/finance/aliases",
  financeDuplicates: (claimId: string) => `/finance/claims/${encodeURIComponent(claimId)}/duplicates`,
  adminHome: "/admin",
  adminOcr: "/admin/ocr",
  adminQr: "/admin/qr",
  adminAccounts: "/admin/accounts",
  adminCodes: "/admin/codes",
  adminMail: "/admin/mail",
  adminMailConfirm: "/admin/mail/confirm", // #t=<test-mail confirm token>
  adminMailJobs: "/admin/mail/jobs",
  adminQueue: "/admin/queue",
  adminAudit: "/admin/audit",
  passwordSelfReset: "/password/self-reset", // 9.14.8 self reset by personal email
  passwordMustChange: "/password/must-change", // 9.14.10 A forced change of an admin-set password
} as const;

export const withToken = (base: string, path: string, token: string) => `${base}${path}#t=${encodeURIComponent(token)}`;
