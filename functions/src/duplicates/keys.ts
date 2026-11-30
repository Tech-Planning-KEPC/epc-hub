// Document keys and tunables for duplicate prevention (design.md 6.8).
import { db } from "../lib/firebase";
import { sha256Hex } from "../lib/links";

/** Fingerprint algorithm version (dHash 64-bit on a 9x8 grey image). Bump => rebuild index with a batch job. */
export const FP_ALGO = "dh1";
/** Q32: candidate threshold (Hamming distance). Tuned in the pilot; default 10. Override via env. */
export const FP_MAX_DISTANCE = Number(process.env.DUP_FP_MAX_DISTANCE ?? 10);
/** Read budget per fingerprint chunk (design 6.8 읽기 예산): 2,000 members, 500 per page. */
export const FP_CHUNK_BUDGET = 2000;
export const FP_CHUNK_PAGE = 500;
/** Above this many distinct merchant keys a summary doc switches to overflow mode (6.8 merchantCounts 규칙). */
export const MERCHANT_KEY_LIMIT = 200;
/** Members per page on the finance comparison screen. */
export const MEMBER_PAGE_SIZE = 10;
/** Max stored candidates per receipt (image / near-info). */
export const MAX_CANDIDATES = 20;
export const SCAN_MAX_ATTEMPTS = 3;

export const metaKeyOf = (receiptDate: string, amountCents: number) => `${receiptDate}_${amountCents}`;

/** merchantCounts key: never the user's string itself (6.8). */
export const merchantCountKey = (merchantKey: string | null) =>
  merchantKey ? `m_${sha256Hex(merchantKey).slice(0, 16)}` : "none";

export const memberIdOf = (claimId: string, receiptId: string) => `${claimId}_${receiptId}`;

export const refs = {
  fileHash: (sha: string) => db.doc(`receiptFileHashes/${sha}`),
  summary: (metaKey: string) => db.doc(`receiptMetaKeys/${metaKey}`),
  member: (metaKey: string, memberId: string) => db.doc(`receiptMetaKeys/${metaKey}/members/${memberId}`),
  members: (metaKey: string) => db.collection(`receiptMetaKeys/${metaKey}/members`),
  /** Per-claim ledger of currently held reservations (functions-only; lets cancel/resubmit find own records in 1 read). */
  ledger: (claimId: string) => db.doc(`receiptReservations/${claimId}`),
  fpMembers: (chunkNo: number, chunkHex: string) => db.collection(`receiptFingerprints/${FP_ALGO}_${chunkNo}_${chunkHex}/members`),
  fpMember: (chunkNo: number, chunkHex: string, memberId: string) =>
    db.doc(`receiptFingerprints/${FP_ALGO}_${chunkNo}_${chunkHex}/members/${memberId}`),
  review: (claimId: string) => db.doc(`claims/${claimId}/finance/duplicateReview`),
  claim: (claimId: string) => db.doc(`claims/${claimId}`),
  file: (claimId: string, fileId: string) => db.doc(`claims/${claimId}/files/${fileId}`),
  files: (claimId: string) => db.collection(`claims/${claimId}/files`),
  scanJob: (id: string) => db.doc(`scanJobs/${id}`),
  alias: (id: string) => db.doc(`merchantAliases/${id}`),
  aliases: () => db.collection("merchantAliases"),
};

export const thumbPathOf = (claimId: string, fileId: string, page: number) => `thumbnails/${claimId}/${fileId}/${page}.jpg`;
export const fpMemberIdOf = (claimId: string, fileId: string, page: number, generation: string) =>
  `${claimId}_${fileId}_${page}_${generation}`;
/** 64-bit fingerprint as 16 hex chars -> four 16-bit chunks (4 hex chars each). */
export const fpChunks = (fp: string) => [0, 1, 2, 3].map((i) => fp.slice(i * 4, i * 4 + 4));

export function hamming(a: string, b: string): number {
  let d = 0;
  for (let i = 0; i < 16; i += 4) {
    let x = parseInt(a.slice(i, i + 4), 16) ^ parseInt(b.slice(i, i + 4), 16);
    while (x) {
      d += x & 1;
      x >>>= 1;
    }
  }
  return d;
}
