// Shared constants (design.md ch.5, 6, 8, 10). Imported by functions and web.

export const REGION = "us-west1";
export const TIME_ZONE = "America/Los_Angeles";
export const LOGIN_EMAIL_DOMAIN = "accounts.invalid";

export const ACCOUNT_TYPES = ["admin", "finance", "chair", "dept"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export const ACCOUNT_STATUSES = [
  "unregistered",
  "pending_approval",
  "active",
  "resetting",
  "disabled",
  "closed",
] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export const AUTH_ACCOUNT_STATUSES = ["active", "enrolling", "retired", "abandoned"] as const;
export type AuthAccountStatus = (typeof AUTH_ACCOUNT_STATUSES)[number];

export const CLAIM_STATUSES = [
  "dept_review",
  "chair_review",
  "finance_review",
  "check_pending",
  "check_sent",
  "deposited",
  "rejected",
  "cancelled",
] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

export const STAGES = ["dept", "chair", "finance"] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_STATUS: Record<Stage, ClaimStatus> = {
  dept: "dept_review",
  chair: "chair_review",
  finance: "finance_review",
};

export const LIMITS = {
  maxNotifyEmails: 5,
  maxRounds: 10,
  receiptsPerClaim: 20,
  filesPerReceipt: 3,
  allocationsPerReceipt: 5,
  allocationsPerClaim: 50,
  filesPerDraft: 30,
  bytesPerDraft: 60 * 1024 * 1024,
  bytesPerFile: 10 * 1024 * 1024,
  pdfMaxPages: 20,
  imageMaxSide: 8000,
  imageMaxPixels: 40_000_000,
  merchantMaxLen: 60,
  descriptionMaxLen: 200,
  reasonMaxLen: 200,
  partialReasonMin: 5,
  minAllocationCents: 1,
  maxReceiptCents: 9_999_999, // $99,999.99
  maxClaimCents: 99_999_999, // $999,999.99
  passwordMinLength: 6, // user decision 2026-12-01 (design 9.5 3)
  sessionMaxDays: 30,
  initialLoginDays: 14,
  initialLoginMaxFailures: 5,
  draftHours: 48,
  slotHours: 2,
  emailCodeMinutes: 15,
  emailCodeMaxAttempts: 5,
  verifiedDeviceDays: 90,
  credentialOpMinutes: 60,
  receiptUrlSeconds: 300,
} as const;

export const DEPOSIT = {
  firstReminderDays: 7,
  everyDays: 3,
  blockAfterDays: 30,
} as const;

export const LINK_TTL_DAYS = {
  view: 365,
  edit: 100,
  cancel: 100,
  deposit: 365,
} as const;

export const ALLOWED_UPLOAD_TYPES = [
  "image/jpeg",
  "image/png",
  "image/heic",
  "image/heif",
  "image/webp",
  "application/pdf",
] as const;

export const OPS_EMAIL_DEFAULT = "tech-planning@kepc.org";
export const MAIL_ALLOWED_DOMAIN = "kepc.org";
export const MAIL_FROM_NAME_DEFAULT = "임마누엘장로교회 지출청구";

// Login ids (design 2.2, 9.2, 9.13). The default (temporary) login id of an account is
// `tech-planning+{account code}@kepc.org`; the initial password is the account code.
export const LOGIN_ID_TEMP_PREFIX = "tech-planning+";
export const LOGIN_ID_TEMP_DOMAIN = "kepc.org";
export const defaultLoginIdFor = (accountId: string) => `${LOGIN_ID_TEMP_PREFIX}${accountId}@${LOGIN_ID_TEMP_DOMAIN}`;
/** settings/registration.mode (9.2 운영 차단). Missing or unknown value = registration stopped. */
export const REGISTRATION_MODES = ["enforce", "dev_open"] as const;
export type RegistrationMode = (typeof REGISTRATION_MODES)[number];

/** Version of the auto-read notice shown before photos are sent (design 6.9.1). Bump when the text changes. */
export const OCR_NOTICE_VERSION = "ocr-notice-v1";
