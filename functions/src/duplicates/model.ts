// Module-local document shapes for 6.8 reservation docs and the finance review doc (design 5.9, 6.8).
import type { Timestamp } from "firebase-admin/firestore";
import type { Actor } from "../shared/types";
import type { FpSource, FpVersion } from "./fingerprint";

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
  /**
   * Claimant email key of the owning claim (6.10 본인 청구 중복 확인). Written on every member write; older members
   * get it from the backfill (ownBackfill.ts). Indexed with status + registeredAt for the own-claim query.
   */
  claimantEmailKey?: string;
  /**
   * 1.17 ② 보조 판정 evidence of this receipt's photo set (HMACs only, txnJudge.MemberTxn), null = 모름 / not stored
   * (mode off). Server-only, never returned; excluded from single-field indexes (firestore.indexes.json).
   */
  txn?: import("./txnJudge").MemberTxn | null;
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
  /** Index version (6.11 지문 버전 이관). Missing on members written before versions were recorded (= dh1). */
  version?: FpVersion;
  /** Where the fingerprint input came from: the upload bytes, or the re-saved archive copy (backfill). */
  source?: FpSource;
}

/** Per-file fingerprints of one version (claims/{id}/files/{fileId}.fingerprintSets[version]). */
export interface FingerprintSet {
  fps: string[]; // per page; "" = page not fingerprinted
  source: FpSource;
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
  /** Smallest distance over the versions that matched (distances of different versions are separate measures). */
  distance: number;
  /** Versions whose index found this pair, with their own distance (병행 기간: 두 버전 후보를 합침). */
  distances?: Partial<Record<FpVersion, number>>;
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
  /** Per searched version: read range and whether its index is known complete (6.11 대조 전 부분 결과). */
  versions?: Partial<Record<FpVersion, ScanVersionDetail>>;
}

export interface ScanVersionDetail {
  pagesFingerprinted: number;
  chunksRead: number;
  chunksTruncated: number;
  membersRead: number;
  indexComplete: boolean;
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
  /** 1.17 ② 보조 판정 records per round, per receipt (txnJudge.TxnMatchRecord; no values, no HMACs). */
  txnMatch?: Record<string, Record<string, import("./txnJudge").TxnMatchRecord>>;
}
