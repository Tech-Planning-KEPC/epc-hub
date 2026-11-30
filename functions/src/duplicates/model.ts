// Module-local document shapes for 6.8 reservation docs and the finance review doc (design 5.9, 6.8).
import type { Timestamp } from "firebase-admin/firestore";
import type { Actor } from "../shared/types";

export interface FileHashDoc {
  claimId: string;
  receiptId: string;
  fileId: string;
  status: "active" | "released";
  round: number;
  updatedAt: Timestamp;
}

export interface SummaryDoc {
  activeCount: number;
  /** "m_<hash16>" | "none" -> active count. Emptied (and unused) once overflow is set. */
  merchantCounts: Record<string, number>;
  version: number;
  overflow: boolean;
  updatedAt?: Timestamp;
}

export interface MemberDoc {
  kind: "meta";
  claimId: string;
  receiptId: string;
  receiptDate: string;
  amountCents: number;
  /** Normalized merchant or "NONE" (design 5.9). */
  merchantNorm: string;
  /** merchantCounts key: "m_<hash16>" | "none". Indexed with status for overflow queries. */
  merchantKey: string;
  status: "active" | "released";
  exception: boolean;
  round: number;
  fileIds: string[];
  registeredAt: Timestamp;
  releasedAt: Timestamp | null;
}

export interface LedgerMember {
  metaKey: string;
  receiptId: string;
  merchantKey: string; // count key
}

export interface LedgerDoc {
  claimId: string;
  status: "active" | "released";
  round: number;
  files: { sha: string; receiptId: string; fileId: string }[];
  members: LedgerMember[];
  updatedAt: Timestamp;
}

export interface FpMemberDoc {
  kind: "fp";
  claimId: string;
  receiptId: string;
  fileId: string;
  page: number;
  generation: string;
  round: number;
  fingerprint: string;
  status: "active" | "released";
  updatedAt: Timestamp;
}

export interface ImageCandidate {
  claimId: string;
  receiptId: string;
  fileId: string;
  page: number;
  /** Own side of the match. */
  ownReceiptId: string;
  ownFileId: string;
  ownPage: number;
  distance: number;
  foundAt: Timestamp;
}

export interface ConfirmationRecord {
  round: number;
  receiptId: string;
  fileIds: string[];
  fileHashes: string[];
  metaKey: string;
  merchantKey: string;
  version: number;
  memberCount: number;
  memberIdsHash: string;
  by: Actor;
  at: Timestamp;
  memo: string | null;
}

export interface ScanDetail {
  round: number;
  status: "done" | "partial" | "failed";
  pagesTotal: number;
  pagesFingerprinted: number;
  chunksRead: number;
  chunksTruncated: number;
  membersRead: number;
  error: string | null;
  at: Timestamp;
}

export interface ReviewDoc {
  claimId: string;
  /** Latest scan details (read range for "부분 결과"). */
  scan?: ScanDetail;
  /** Image candidates per round, per own receipt. */
  rounds?: Record<string, { image: Record<string, ImageCandidate[]>; computedAt: Timestamp }>;
  /** Image matches found later by OTHER claims' scans pointing at this claim (확인 뒤 새 후보). Key: unique pair. */
  reverse?: Record<string, ImageCandidate>;
  confirmations?: Record<string, Record<string, ConfirmationRecord>>;
  scanAck?: Record<string, { status: string; memo: string; by: Actor; at: Timestamp }>;
}
