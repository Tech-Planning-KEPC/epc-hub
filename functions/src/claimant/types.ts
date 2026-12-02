// Module-local document shapes for the claimant module (design.md 5.9, 6.5, 6.6, 10.3).
import type { Timestamp } from "firebase-admin/firestore";

export type DraftKind = "new" | "revision" | "cancel" | "lookup"; // lookup: my-claims list only (design 10.3, 1.16)

export interface DraftLock {
  lockId: string;
  expiresAt: Timestamp;
  /** Draft version pinned when the lock was taken (6.5 초안 버전과 제출 잠금). */
  version: number;
}

export interface LastDecision {
  key: string;
  /** Hash of the whole submission except per-card exception reasons (6.8 면제 rule). */
  restSig: string;
  exceptions: Record<string, string | null>;
  sameInfoCards: string[];
}

/**
 * drafts/{draftId}. kind "new" = 작성 초안, "revision" = 수정 초안 (6.6), "cancel" = 취소 전 이메일 재확인용.
 * `claimId` is the pre-allocated claim id for "new" drafts, and the target claim for revision/cancel drafts.
 */
export interface DraftDoc {
  kind: DraftKind;
  uid: string;
  claimId: string;
  baseRound: number | null;
  /**
   * "cleaning" (6.9.8): set by cleanupJobs once the draft expired and no submit lock is live (incl. margin). From then
   * on every claimant path rejects the draft, Storage rules refuse new uploads, and the parent doc is deleted last.
   */
  status: "open" | "submitted" | "void" | "cleaning";
  version: number;

  /** Revision/cancel drafts: the claim's claimant email (cannot change, 6.6). */
  fixedEmail: string | null;
  email: string | null;
  emailKey: string | null;
  emailVerifiedAt: Timestamp | null;
  emailVerifiedBy: "code" | "device" | null;
  /** When verified by remembered device: the device record's creation time (90-day rule for edit/cancel). */
  deviceVerifiedAt: Timestamp | null;
  emailCode: { hash: string; email: string; expiresAt: Timestamp; attempts: number } | null;

  /** Upload budget held by open slots. */
  slotCount: number;
  slotBytes: number;
  /** Revision drafts: existing files kept in the current round (budget = limit - kept - slots, 6.6). */
  keptFiles: { fileId: string; sizeBytes: number }[];

  lock: DraftLock | null;
  /** Number of charged duplicate rejections on this draft (limit 5, 6.8). */
  rejectCount: number;
  lastDecision: LastDecision | null;

  submittedAt: Timestamp | null;
  /** Revision drafts: the round created by resubmitClaim (idempotent re-call returns it). */
  resultRound: number | null;
  createdAt: Timestamp;
  expiresAt: Timestamp;
  /** Set together with status "cleaning": the status it had before (kept for diagnosis) and when cleaning began. */
  cleaningFrom?: "open" | "submitted" | "void";
  cleaningStartedAt?: Timestamp;
}

/**
 * draftRequests/{sha256(uid:prepareRequestId)} (8.1 첫 화면): createDraft's idempotency key. Written in the same
 * transaction as the draft, so the same anonymous UID + request id always maps to one draft. Server only.
 */
export interface DraftRequestDoc {
  uid: string;
  draftId: string;
  createdAt: Timestamp;
  expiresAt: Timestamp;
}

/** drafts/{draftId}/slots/{slotId}. Read by storage.rules (owned by the rules module) — keep these fields. */
export interface SlotDoc {
  uid: string;
  draftId: string;
  maxBytes: number;
  allowedTypes: string[];
  expiresAt: Timestamp;
  status: "open" | "released";
  path: string;
  createdAt: Timestamp;
}

/** verifiedDevices/{id} where id = hmac("device", secret). Secret only lives on the device (10.3). */
export interface VerifiedDeviceDoc {
  emailKey: string;
  secretHash: string;
  createdAt: Timestamp;
  expiresAt: Timestamp;
  lastUsedAt: Timestamp | null;
}

/** submitDecisions/{submissionKey} (6.8 중복 거부 한도). */
export interface SubmitDecisionDoc {
  draftId: string;
  result: "accepted" | "rejected";
  claimId: string | null;
  round: number | null;
  conflicts: { receiptId: string; kind: string }[];
  charged: boolean;
  at: Timestamp;
  /** For cleanup (cleanupJobs may delete expired decisions). */
  expiresAt?: Timestamp;
}
