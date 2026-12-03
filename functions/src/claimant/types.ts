// Module-local document shapes for the claimant module (design.md 5.9, 6.5, 6.6, 10.3).
import type { Timestamp } from "firebase-admin/firestore";

export type DraftKind = "new" | "revision" | "cancel" | "lookup" | "report"; // lookup: my-claims list only (design 10.3, 1.16)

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
 * drafts/{draftId}. kind "new" = 작성 초안, "revision" = 수정 초안 (6.6), "cancel" = 취소 전 이메일 재확인용,
 * "lookup" = 내 청구 목록 조회용 (10.3, 1.16): expiresAt is the preparation deadline (creation + 45 min) until the code is
 * verified, then emailVerifiedAt + 30 min (set once in the verifying transaction, never extended).
 * `claimId` is the pre-allocated claim id for "new" drafts, the target claim for revision/cancel drafts, "" for lookup.
 */
export interface DraftDoc {
  kind: DraftKind;
  uid: string;
  claimId: string;
  baseRound: number | null;
  baseStatus?: import("../shared/constants").ClaimStatus;
  linkVersion?: number;
  resultClaimNo?: string;
  reportCodeGeneration?: number;
  reportCodeIssuedAt?: Timestamp;
  reportNumber?: string;
  /**
   * "cleaning" (6.9.8): set by cleanupJobs once the draft expired and no submit lock is live (incl. margin). From then
   * on every claimant path rejects the draft, Storage rules refuse new uploads, and the parent doc is deleted last.
   */
  status: "open" | "submitted" | "void" | "cleaning";
  version: number;

  /** Count of attachment changes, excluding verification and other draft updates. */
  attachmentVersion?: number;

  /** Revision/cancel drafts: the claim's claimant email (cannot change, 6.6). */
  fixedEmail: string | null;
  email: string | null;
  emailKey: string | null;
  emailVerifiedAt: Timestamp | null;
  emailVerifiedBy: "code" | "device" | null;
  /**
   * 10.3 기기 기억 (1.16 Q53): when emailVerifiedBy is "device", the verifiedDevices doc id that verified it (never the
   * secret). Re-checked by prefill/submit (device_verification_lost). Only "new" drafts are ever device-verified.
   */
  verifiedDeviceId: string | null;
  /** 공용 기기 모드 for this draft: no remembered device is used or issued (sticky until set back by the screen). */
  publicDevice?: boolean;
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
  kind?: DraftKind;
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

/**
 * verifiedDevices/{id} where id = hmac("verifiedDevice", secret). Secret only lives in the browser (10.3 기기 기억).
 * Issued only by a successful CODE verification of a "new" draft outside public-device mode; 90 days, never extended.
 * Missing status (records from before 1.16) counts as "active".
 */
export interface VerifiedDeviceDoc {
  emailKey: string;
  secretHash: string;
  issuedAt: Timestamp;
  expiresAt: Timestamp;
  status: "active" | "revoked";
  revokedAt?: Timestamp | null;
}

/** submitDecisions/{submissionKey} (6.8 중복 거부 한도). */
export interface SubmitDecisionDoc {
  draftId: string;
  result: "accepted" | "rejected";
  claimId: string | null;
  round: number | null;
  /** sameReceipt: 1.17 "같은 영수증으로 보입니다" (no other-claim information). */
  conflicts: { receiptId: string; kind: string; sameReceipt?: true }[];
  charged: boolean;
  at: Timestamp;
  /** For cleanup (cleanupJobs may delete expired decisions). */
  expiresAt?: Timestamp;
}
