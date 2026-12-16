// accounts module: document shapes, refs and small helpers (design.md 5.4, 5.9, 9.x).
import type { DocumentReference, Timestamp, Transaction } from "firebase-admin/firestore";
import type { AccountType } from "../shared/constants";
import { LIMITS } from "../shared/constants";
import type { Actor, AdminsSettings, UserAccount } from "../shared/types";
import { db } from "../lib/firebase";
import { invalid } from "../lib/errors";
import { isBlockedPassword } from "./passwordBlocklist";

export const userRef = (accountId: string) => db.doc(`users/${accountId}`);
export const authAccountRef = (uid: string) => db.doc(`authAccounts/${uid}`);
export const holderRef = (accountId: string, round: number) => db.doc(`users/${accountId}/holders/${round}`);
export const notifyEmailsCol = (accountId: string) => db.collection(`users/${accountId}/notifyEmails`);
export const requestRef = (id: string) => db.doc(`registrationRequests/${id}`);
export const opRef = (opId: string) => db.doc(`credentialOps/${opId}`);
export const attemptUidRef = (uid: string) => db.doc(`credentialAttemptUids/${uid}`);
export const recoveryRef = (id: string) => db.doc(`recoveryDeliveries/${id}`);
export const operatorRecoveryRef = (id: string) => db.doc(`operatorRecoveries/${id}`);
export const regEmailCheckRef = (id: string) => db.doc(`registrationEmailChecks/${id}`);
/** settings/admins = AdminsSettings { active: accountId[] } (9.9). Written only by this module (revoke / activation). */
export const adminsRef = () => db.doc("settings/admins") as DocumentReference<AdminsSettings>;
/** roles/finance: { activeAccounts, openWork } (6.7). This module keeps activeAccounts; claims/payments keep openWork. */
export interface FinanceRoleDoc {
  activeAccounts: number;
  openWork: number;
}
export const financeRef = () => db.doc("roles/finance") as DocumentReference<FinanceRoleDoc>;

/** Users doc as written by this module (shared UserAccount + module fields). */
export interface UserDoc extends UserAccount {
  /** Why the account is `resetting`: a reset in progress, or a quarantine waiting for an admin reset (9.4, 9.5). */
  resettingFor?: "reset" | "quarantine" | null;
  /** Current operator recovery / bootstrap record; a rerun replaces it so older links die (9.12). */
  operatorRecoveryId?: string | null;
  // ---- login id and login mail (2.2, 5.4, 9.2, 9.13) ----
  /** Login id = the position's mail address, normalized (lowercase). Reserved in loginIds/{sha256}. */
  loginId?: string | null;
  /** +1 on every login id change; challenges, checks and handovers are bound to it. */
  loginIdVersion?: number;
  /** Written by the server: temporary at creation (default address), assigned once an admin sets a real one. */
  loginIdKind?: "temporary" | "assigned";
  /** @deprecated 9.14.4 removes registrationGrantNo (handover binds to holderRound + loginIdVersion). */
  registrationGrantNo?: number;
  /** @deprecated 9.14.4 removes the initial login challenge. */
  currentInitialChallengeId?: string | null;
  mailboxHandover?: MailboxHandover | null;
  currentLoginEmailCheckId?: string | null;
  /** Current open registration request (set by submitRegistration / reactivation). */
  currentRegistrationRequestId?: string | null;
  /** loginIdVersion at which the holder removed the "login mail" notify entry (no automatic re-add, no nagging). */
  loginMailRemovedVersion?: number | null;
  // ---- personal email login (9.14.7, 9.14.10 E). Written only through accounts/addressReservations.ts ----
  /** Active login alias (로그인용 개인 이메일). Valid only together with loginIds/{keyHash} (two-way reservationId). */
  loginAlias?: LoginAlias | null;
  /**
   * The registration request's personal email reservation while it is `pending` (submit -> complete). The back-reference
   * that makes a pending loginIds alias doc valid (same reservationId); moved to loginAlias on activation.
   */
  pendingLoginAlias?: PendingLoginAlias | null;
}

/** users.loginAlias (9.14.10 E). */
export interface LoginAlias {
  /** Normalized address (normalizeLoginId). */
  email: string;
  /** loginIds doc id = sha256(email). */
  keyHash: string;
  reservationId: string;
  holderRound: number;
  setAt: Timestamp;
  /** Last change by the holder (9.14.10 G 72-hour rule). null when set at registration and never changed. */
  changedAt: Timestamp | null;
}

/** users.pendingLoginAlias: back-reference of a pending alias reservation (registration request). */
export interface PendingLoginAlias {
  email: string;
  keyHash: string;
  reservationId: string;
  requestId: string;
  holderRound: number;
  reservedAt: Timestamp;
}

export interface MailboxHandover {
  holderRound: number;
  loginIdVersion: number;
  /** @deprecated 9.14.4: handovers bind to holderRound + loginIdVersion only; older docs may still carry it. */
  registrationGrantNo?: number;
  loginId: string;
  kind: "org_mailbox" | "personal";
  confirmedBy: Actor;
  confirmedAt: Timestamp;
}

export type RequestKind = "registration" | "password_reset";
export type RequestStatus = "pending" | "approved" | "rejected" | "completed" | "expired" | "superseded";

export interface RequestDecision {
  by: Actor;
  method: string | null;
  reason: string | null;
  at: Timestamp;
}

export type RequestDelivery =
  | { kind: "email"; email: string; emailId: string | null }
  | { kind: "recovery"; email: string; deliveryId: string };

/** registrationRequests/{id}: registration requests and password reset requests (9.5, 9.7). */
export interface RegistrationRequestDoc {
  kind: RequestKind;
  /** initial: submitted after initial login. reactivation: adminReactivateAccount. admin: adminSendPasswordResetLink. */
  source: "initial" | "reactivation" | "self" | "admin";
  accountId: string;
  accountType: AccountType;
  scopeCode: string | null;
  label: string;
  committeeCode: string | null;
  approverType: "chair" | "admin";
  approverAccountId: string | null;
  holderRound: number;
  /** registration: users.registrationRequestNo that this request (and its link) is bound to. */
  requestNo: number;
  /** password_reset: bumped whenever a new reset link is sent; the link carries it. */
  linkNo: number;
  status: RequestStatus;
  /** emails: every verified address (login mail first). loginEmail: the login mail proven by the initial challenge. */
  applicant: { name: string; phone: string; emails: string[]; loginEmail?: string | null } | null;
  /** initial registrations: the initial-login challenge and login id version the request was submitted with. */
  initialChallengeId?: string | null;
  loginIdVersion?: number | null;
  decision: RequestDecision | null;
  delivery: RequestDelivery | null;
  escalatedAt: Timestamp | null;
  linkSentAt: Timestamp | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  completedAt: Timestamp | null;
}

export type AttemptStatus = "pending" | "confirmed" | "winner" | "lost" | "abandoned" | "reclaiming";

export interface CredentialAttempt {
  no: number;
  uid: string;
  status: AttemptStatus;
  createdAt: Timestamp;
  confirmedAt?: Timestamp | null;
  /** Cleanup result once reclaimed (9.11 정리). */
  closed?: "deleted" | "never_created" | null;
  missingSince?: Timestamp | null;
}

export type OpKind = "registration" | "operator" | "change" | "reset" | "self_reset";

export interface CredentialOpDoc {
  opId: string;
  kind: OpKind;
  accountId: string;
  accountType: AccountType;
  evidenceHash: string;
  secretHash: string;
  epoch: number;
  /** change: the login that started the op must still be linked at switch time. */
  startAuthUid: string | null;
  ref: {
    requestId?: string; // registrationRequests id (registration, reset)
    requestNo?: number;
    linkNo?: number;
    holderRound: number;
    emailId?: string | null;
    deliveryId?: string | null;
    operatorRecoveryId?: string | null;
  };
  /** "aborted" (1.26, 9.10.2 D7): the session that started the op ended before the switch (abortReason). */
  status: "open" | "done" | "expired" | "superseded" | "aborted";
  attempts: CredentialAttempt[];
  nextAttemptNo: number;
  winnerUid: string | null;
  expiresAt: Timestamp;
  createdAt: Timestamp;
  doneAt: Timestamp | null;
  /** true until every non-winner attempt has been reclaimed and closed (cleanupAuthAccounts). */
  needsCleanup: boolean;
  /**
   * 9.10.2 D7: the staff session that started (or last continued) the op — change and admin_set only. The switch
   * re-judges it (active login + C); a missing value (ops made before 1.26) skips that check.
   */
  startSession?: { uid: string; authTime: number } | null;
  /** 9.10.2 D7: SHA-256 (hex) of the screen's recovery secret; stored once when the op is created, never changed. */
  recoveryHash?: string | null;
  abortedAt?: Timestamp | null;
  abortReason?: "start_session_ended" | null;
}

// ---------- identifiers ----------

export const ACCOUNT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$/;

/** Login ids are case-insensitive (2.2). Returns the normalized id or null if it cannot be a valid id. */
export function normalizeAccountId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  return ACCOUNT_ID_RE.test(s) ? s : null;
}

export function requireAccountId(raw: unknown): string {
  const id = normalizeAccountId(raw);
  if (!id) invalid("invalid_account_id", "아이디 형식이 올바르지 않습니다.");
  return id;
}

export const committeeOfScope = (scopeCode: string | null) => (scopeCode ? scopeCode.split(".")[0] : null);

// ---------- emails ----------

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (s.length > 254 || !EMAIL_RE.test(s)) return null;
  if (s.endsWith("@accounts.invalid") || s.endsWith(".invalid")) return null;
  return s;
}

// ---------- passwords (9.5 3: 6+ chars, common passwords refused; 8.3.0 I5 local blocklist) ----------

/** Returns a reason code if the password is not acceptable, else null. */
export function passwordProblem(pw: string, accountId: string): string | null {
  if (typeof pw !== "string" || pw.length < LIMITS.passwordMinLength) return "password_too_short";
  if (pw.length > 128) return "password_too_long";
  const lower = pw.toLowerCase();
  if (isBlockedPassword(lower)) return "password_too_common";
  if (lower.includes(accountId.toLowerCase())) return "password_contains_id";
  if (/^(.)\1+$/.test(pw)) return "password_too_common";
  if ("01234567890123456789".includes(pw) || "abcdefghijklmnopqrstuvwxyz".includes(lower)) return "password_too_common";
  return null;
}

export function requireGoodPassword(pw: string, accountId: string) {
  const p = passwordProblem(pw, accountId);
  if (p) invalid(p, "비밀번호 조건에 맞지 않습니다.");
}

// ---------- tx helpers ----------

export async function getUserTx(tx: Transaction, accountId: string): Promise<UserDoc | null> {
  const s = await tx.get(userRef(accountId));
  return s.exists ? (s.data() as UserDoc) : null;
}

export const epochOf = (u: Pick<UserAccount, "credentialControl">) => u.credentialControl?.epoch ?? 0;

export const accountRecipient = (u: Pick<UserAccount, "accountId" | "holderRound">) => ({
  kind: "account" as const,
  accountId: u.accountId,
  holderRound: u.holderRound,
});

export const ADMINS_RECIPIENT = { kind: "admins" as const };

export function labelFor(accountType: AccountType, accountId: string): string {
  const suffix = accountId.match(/-(\d+)$/)?.[1];
  const base = accountType === "admin" ? "관리자" : accountType === "finance" ? "재정부" : accountId;
  return suffix && (accountType === "admin" || accountType === "finance") ? `${base} ${suffix}` : base;
}

export const minutesFromNow = (m: number) => Date.now() + m * 60_000;
