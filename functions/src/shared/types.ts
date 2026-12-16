// Firestore document shapes (design.md ch.5). Shared by functions and web.
// Timestamps are typed structurally so both firebase-admin and the web SDK Timestamp fit.
import type { AccountStatus, AccountType, AuthAccountStatus, ClaimStatus, Stage } from "./constants";

export interface Ts {
  toMillis(): number;
}

export interface Committee {
  code: string;
  name: string;
  slug: string;
  sortOrder: number;
  claimable: boolean;
  active: boolean;
  chairId: string | null;
  /** Lifecycle (6.7 위원회·부서 종료). Missing means "active". Usable only when active && claimable && status active. */
  status?: OrgStatus;
  closingAt?: Ts | null;
  closedAt?: Ts | null;
  deactivateReason?: string | null;
  updatedAt?: Ts;
  updatedBy?: string;
}

export type OrgStatus = "active" | "closing" | "closed";

export interface LeaderRedirect {
  toDeptCode: string;
  toId: string;
  reason: string;
  setBy: { accountId: string; authUid: string };
  setAt: Ts;
  /**
   * 9.14.1: "delegation" = set while the department leader account is active (임시 위임); "vacancy" = set while it is
   * not (빈자리, the 6.3 case). Missing on redirects set before 1.19 = "vacancy".
   */
  kind?: "vacancy" | "delegation";
  /** 9.14.1 끝나는 날: Pacific date "YYYY-MM-DD" (inclusive), or null = until released. Missing = null. */
  endsOn?: string | null;
  /**
   * 9.14.10 F: the instant the redirect stops routing = start of the Pacific day AFTER endsOn (00:00 PT). New
   * submissions compare against this directly. null/missing = no end. Use redirectEndsAtMs(endsOn) (shared/time.ts).
   */
  endsAt?: Ts | null;
}

export interface Department {
  code: string;
  committeeCode: string;
  name: string;
  slug: string;
  sortOrder: number;
  claimable: boolean;
  active: boolean;
  leaderId: string | null;
  redirectVersion: number;
  redirect: LeaderRedirect | null;
  status?: OrgStatus;
  closingAt?: Ts | null;
  closedAt?: Ts | null;
  deactivateReason?: string | null;
  updatedAt?: Ts;
  updatedBy?: string;
}

export interface ItemCode {
  code: string;
  departmentCode: string;
  committeeCode: string;
  name: string;
  claimable: boolean;
  active: boolean;
  usedCount: number;
  createdAt?: Ts;
  createdBy?: string;
  updatedAt?: Ts;
  updatedBy?: string;
}

export interface UserAccount {
  accountId: string;
  authUid: string | null;
  accountType: AccountType;
  scopeCode: string | null;
  label: string;
  status: AccountStatus;
  registrationRequestNo: number;
  credentialControl: { epoch: number; opId: string | null } | null;
  holderRound: number;
  holderName: string | null;
  holderPhone: string | null;
  openAssignments: number;
  /** 9.14.5: holder's church member number (digits, 1-10). Cleared on reset. Missing = null. */
  holderMemberNo?: string | null;
  /** @deprecated 9.14.4 removes the initial login (account code as password). Do not use in new code. */
  initialLoginUntil?: Ts | null;
  /** @deprecated 9.14.4 removes the initial login. Do not use in new code. */
  initialLoginFailures?: number;
  createdAt?: Ts;
  createdBy?: string;
  lastLoginAt?: Ts | null;
  /** 9.10.2 B: written whenever a write ends a session of this account's login (signal only, never read). */
  sessionsChangedAt?: Ts | null;
}

export interface AuthAccount {
  accountId: string;
  accountType: AccountType;
  scopeCode: string | null;
  status: AuthAccountStatus;
  createdFor: string; // e.g. "registration" | "password_change" | "password_reset" | "bootstrap" | "operator_recovery" | "reactivation"
  opId?: string | null;
  attemptNo?: number | null;
  enrollingUntil?: Ts | null;
  createdAt?: Ts;
  retiredAt?: Ts | null;
  /** Admin login in a dev project with ADMIN_TOTP=off (9.10.1 B). Only the dev rules accept it. */
  mfa?: "off";
  /**
   * 9.14.5: how this login's password came to be. registration = completeRegistration; self_change = the holder
   * changed it (9.6); admin_set = an admin set it (9.14.2, comes with mustChange); reset_link = reset link or self
   * reset by personal email (9.7, 9.14.8). Missing on logins made before 1.19 (treat like "registration").
   */
  origin?: AuthOrigin;
  /**
   * 9.14.2 / 9.14.10 A: true = this login may only finish the password change (and read its own name). Every other
   * callable and every rules read is refused (lib/session.ts loginGate, firestore.rules staff()). Missing = false.
   */
  mustChange?: boolean;
  /** 9.14.2: admin-set password deadline (7 days). After it the login can no longer be used at all. */
  mustChangeUntil?: Ts | null;
  /** 9.14.10 A 전달 코드: hash of the 8-digit transfer code the admin hands over with the password. Never the code. */
  transferCodeHash?: string | null;
  /** 9.10.2 B: why this login was retired (written by the retire transactions; older docs have none). */
  retiredFor?: RetiredFor | null;
  /**
   * 9.10.2 B/C 로그인 기기 기억: auth_time (seconds, as a decimal string) -> expiry, or the instant the session was
   * released/ended (end mark). Functions only. Admin logins ignore this map (C 2).
   */
  rememberUntil?: Record<string, Ts>;
  /** 9.10.2 C 1: commit time of the last "end every session" transaction (D3 all, D6). Never moves back. */
  sessionsEndedAt?: Ts | null;
}

export const RETIRED_FOR = ["admin_set_expired", "password_changed", "account_ended"] as const;
export type RetiredFor = (typeof RETIRED_FOR)[number];

export const AUTH_ORIGINS = ["registration", "self_change", "admin_set", "reset_link"] as const;
export type AuthOrigin = (typeof AUTH_ORIGINS)[number];

export interface NotifyEmail {
  email: string;
  status: "pending" | "verified";
  verifyCodeHash: string | null;
  verifyExpiresAt: Ts | null;
  verifyAttempts?: number;
  addedAt?: Ts;
  verifiedAt?: Ts | null;
}

/** Who did something: position account + login uid + holder round/name at that moment. */
export interface Actor {
  accountId: string;
  authUid: string;
  holderRound: number;
  holderName: string | null;
}

export interface StampedActor extends Actor {
  at: Ts;
}

/** Approval record: who approved, plus how they held the assignment (for "OO부 대신 승인" text, 12.1). */
export interface ApprovalRecord extends StampedActor {
  label?: string;
  via?: "normal" | "redirect" | "reassign";
  onBehalfOfDeptName?: string | null;
  /** Status of approval evidence. Its deterministic document key is resolved only by the server. */
  signatureEvidence?: { mode: "required" | "outage"; generation: number; outageId: string | null };
}

export interface Allocation {
  itemCode: string;
  itemName: string;
  description: string;
  amountCents: number;
}

export interface ReceiptEntry {
  receiptId: string;
  receiptDate: string; // YYYY-MM-DD
  merchant: string | null;
  noMerchant?: boolean;
  merchantKey: string | null;
  receiptAmountCents: number;
  fileIds: string[];
  allocations: Allocation[];
  claimedCents: number;
  partialReason: string | null;
  duplicateException: { reason: string } | null;
}

export interface Assignee {
  stage: Stage;
  accountId: string | null;
  role: "finance" | "admin_queue" | null;
  via: "normal" | "redirect" | "reassign";
  redirectedFrom: { deptCode: string; accountId: string; redirectVersion: number } | null;
  since: Ts;
}

export type Delivery = "pickup" | "mail";

export interface Claim {
  claimNo: string;
  draftId: string;
  status: ClaimStatus;
  round: number;
  committeeCode: string;
  committeeName: string;
  departmentCode: string;
  departmentName: string;
  entries: ReceiptEntry[];
  totalCents: number;
  /**
   * own_strong / own_weak (6.10): the claimant's own earlier claim (same email key) matched this receipt; reason is the
   * claimant's [계속 청구] reason. prevClaimNo/prevSubmittedAt are set only on own_* entries.
   */
  duplicateWarnings: {
    receiptId: string;
    kind: "override" | "no_merchant" | "own_strong" | "own_weak";
    reason: string;
    prevClaimNo?: string;
    prevSubmittedAt?: Ts;
  }[];
  restoreNo: number;
  /** Bumped on every assignment mutation; older claims default to zero. */
  assignmentVersion?: number;
  duplicateScan: { round: number; status: "pending" | "done" | "partial" | "failed"; at: Ts } | null;
  claimant: { nameKo: string; nameEn: string; email: string; delivery: Delivery };
  payee: { nameEn: string } | null;
  effectivePayee: { nameEn: string; delivery: Delivery };
  claimantEmailKey: string;
  usedItemCodes: string[];
  assignee: Assignee | null;
  currentAssigneeIds: string[];
  viewerIds: string[];
  approvals: { dept: ApprovalRecord | null; chair: ApprovalRecord | null; finance: ApprovalRecord | null };
  /** `at` is the rejection time used for 30/83/90-day timers; after a restore it is the restore time and the original is in rejectedAt. */
  rejection: (StampedActor & { stage: Stage; reason: string; rejectedAt?: Ts | null; chairProofAccess?: boolean; restoreNo?: number }) | null;
  cancelled: { by: "claimant" | "auto" | { accountId: string; authUid: string }; reason: string; at: Ts; fromStatus?: ClaimStatus } | null;
  restoreInfo?: { restoredAt: Ts; reason: string; fromStatus: ClaimStatus | null } | null;
  paymentId: string | null;
  linkVersion: number;
  submitterUid: string;
  submittedAt: Ts;
  updatedAt: Ts;
  firstSubmittedAt?: Ts;
  /** The one open revision draft (6.6). */
  revisionDraftId?: string | null;
  /** When the claim ended (deposited or cancelled); start of the 180-day link expiry (10.3). */
  closedAt?: Ts | null;
  lastRestore?: { by: Actor; reason: string; at: Ts; previousCancel: Claim["cancelled"] } | null;
  /**
   * 6.10 own-claim comparison of the current round: done, partial (read budget), off (feature gate), unchecked
   * (recovery re-commit without the own comparison). Missing on claims submitted before 6.10.
   */
  ownDupCheck?: { round: number; status: "done" | "partial" | "off" | "unchecked" } | null;
}

export interface ClaimContact {
  claimantPhone: string;
  claimantAddress: MailingAddress | null;
  payeeAddress: MailingAddress | null;
  effectiveAddress: MailingAddress | null;
}

export interface MailingAddress {
  line1: string;
  line2?: string;
  city: string;
  state: string;
  zip: string;
}

export interface ClaimFile {
  fileId: string;
  path: string;
  generation: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  pages: number;
  originalSha256: string;
  storedSha256: string;
  fingerprints: string[];
  thumbnailPath: string | null;
  fingerprintAlgo?: string;
  fingerprintGeneration?: string;
  thumbnailPages?: number[];
  /** 6.11: photo processing version ("imgproc-v1") and mode; null for PDFs and files stored before 6.11. */
  imgprocVersion?: string | null;
  imgprocMode?: "gray" | "color" | null;
  /** 6.11 지문 버전 이관: per-version page fingerprints ("" = page not fingerprinted) and their input source. */
  fingerprintSets?: Partial<Record<"dh1" | "dh2", { fps: string[]; source: "upload" | "resaved" }>>;
  addedInRound: number;
  uploadedAt: Ts;
}

export interface ClaimRound {
  round: number;
  restoreNo?: number;
  submittedAt: Ts;
  committeeCode: string;
  departmentCode: string;
  entries: ReceiptEntry[];
  totalCents: number;
  effectivePayee: { nameEn: string; delivery: Delivery };
  assignments: { stage: Stage; accountId: string | null; via: Assignee["via"]; since: Ts }[];
  viewerIds: string[];
  approvals: Claim["approvals"];
  rejection: Claim["rejection"];
}

export type PaymentStatus = "sent" | "deposited" | "void";

export interface Payment {
  checkNumber: string;
  idempotencyKey: string;
  status: PaymentStatus;
  /** Pacific send date D (reminders, blocking, CSV month). */
  sentOn?: string;
  claimNos?: string[];
  lastReminderOn?: string;
  claimIds: string[];
  payee: { nameEn: string; delivery: Delivery; mailingAddress: MailingAddress | null };
  claimantEmailKey: string;
  totalCents: number;
  issuedDate: string;
  memo: string;
  sentBy: Actor;
  sentAt: Ts;
  reminderSchedule: { firstOn: string; everyDays: number };
  nextReminderOn: string | null;
  remindersSent: number;
  blocksNewClaimsFrom: string;
  deposited: { by: "claimant" | (Actor & { memo: string }); at: Ts } | null;
  void: {
    reason: string;
    physicalStatus: "recovered" | "stop_payment_confirmed" | "pending";
    by: Actor;
    at: Ts;
    physicalRecordedBy?: Actor;
    physicalRecordedAt?: Ts;
    physicalMemo?: string | null;
  } | null;
}

export type ClaimEventType =
  | "submitted"
  | "resubmitted"
  | "approved"
  | "rejected"
  | "cancelled"
  | "restored"
  | "redirected"
  | "reassigned"
  | "check_sent"
  | "deposit_reminder"
  | "deposited"
  | "payment_void"
  | "note";

export interface ClaimEvent {
  type: ClaimEventType;
  round: number;
  stage: Stage | null;
  actor: Actor | "claimant" | "system";
  reason?: string | null;
  details?: Record<string, unknown>;
  fromStatus: ClaimStatus | null;
  toStatus: ClaimStatus | null;
  at: Ts;
}

/** Mail recipient spec stored on a mail event (resolved to addresses later, design.md 7.2/7.3). */
export type MailRecipient =
  | { kind: "account"; accountId: string; holderRound: number }
  | { kind: "role"; role: "finance" }
  | { kind: "admins" }
  | { kind: "ops" }
  | { kind: "claimant"; email: string }
  | { kind: "address"; email: string };

export interface MailEvent {
  type: string; // template key, see functions/src/mail/templates.ts
  claimId: string | null;
  paymentId: string | null;
  to: MailRecipient[];
  cc: MailRecipient[];
  data: Record<string, unknown>; // template data. Never contains link tokens (built at send time).
  dedupeKey: string | null;
  status: "pending" | "expanded" | "no_recipient" | "done" | "error" | "config_error";
  createdAt: Ts;
  /** 7.5.1 D: jobs are not sent before this instant. */
  notBefore?: Ts | null;
  /** Set while a multi-chunk expansion is in progress (7.5.1 F: re-expansion only adds missing jobs). */
  expansionStartedAt?: Ts | null;
  /** status "error": permanent expansion error recorded by the trigger (7.5.1 F). */
  errorReason?: string;
  noRecipientAccountIds?: string[];
  missingToAccountIds?: string[];
  missingCcAccountIds?: string[];
  usedFallback?: boolean;
  jobCount?: number;
  expandedAt?: Ts;
  reexpandedAt?: Ts;
  codeScrubbedAt?: Ts;
  reenqueuedAt?: Ts;
}

/** settings/admins: active admin position accounts (written by the accounts module). */
export interface AdminsSettings {
  active: string[];
}
