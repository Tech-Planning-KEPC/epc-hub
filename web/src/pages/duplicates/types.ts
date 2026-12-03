// Response shapes of getDuplicateCandidates / listMerchantAliases (functions/src/duplicates).
export interface CandidateView {
  claimId: string;
  claimNo: string;
  claimStatus: string;
  sameClaim: boolean;
  receiptId: string;
  receiptDate: string;
  merchant: string | null;
  noMerchant?: boolean;
  receiptAmountCents: number;
  exception: boolean;
  thumb: string | null;
  distance?: number;
  ownFileId?: string;
  ownPage?: number;
  reasons?: string[];
  newAfterConfirmation?: boolean;
}

export interface OwnFile {
  fileId: string;
  fileName: string;
  contentType: string;
  pages: number;
  thumbs: (string | null)[];
  fingerprinted: number;
}

export interface ReceiptReview {
  receiptId: string;
  index: number;
  receiptDate: string;
  merchant: string | null;
  noMerchant: boolean;
  receiptAmountCents: number;
  claimedCents: number;
  exceptionReason: string | null;
  files: OwnFile[];
  metaKey: string;
  version: number;
  memberCount: number;
  confirmation: { status: "valid" | "stale"; at: number; byName: string | null; byAccount: string; memo: string | null } | null;
  /** 1.17 ② 보조 판정 (finance only, no values): high + display mode / passed as "낮음" (mode on). */
  txnMatch?: { sameReceipt: boolean; lowPassed: boolean };
  imageCandidates: CandidateView[];
  nearCandidates: CandidateView[];
}

export interface Overview {
  claim: { claimId: string; claimNo: string; status: string; round: number; departmentName: string; committeeName: string; totalCents: number };
  scan: {
    status: "pending" | "done" | "partial" | "failed";
    at: number | null;
    detail: { pagesTotal: number; pagesFingerprinted: number; chunksRead: number; chunksTruncated: number; membersRead: number } | null;
    ack: { memo: string; at: number; byName: string | null } | null;
  };
  receipts: ReceiptReview[];
}

export interface MemberPage {
  receiptId: string;
  metaKey: string;
  version: number;
  pageNo: number;
  totalPages: number;
  memberCount: number;
  members: CandidateView[];
  restarted: boolean;
  nextCursor: string | null;
  snapshot: string | null;
}

export interface AliasItem {
  id: string;
  label: string;
  names: string[];
  updatedAt: number | null;
  updatedBy: string;
}

export const SCAN_TEXT: Record<string, string> = {
  pending: "후보 계산 중",
  done: "후보 계산 완료",
  partial: "부분 결과",
  failed: "후보 계산 실패",
};

export const REASON_TEXT: Record<string, string> = {
  date_near: "날짜 하루 차이",
  amount_near: "금액 1달러 이내 차이",
  same_merchant: "같은 상호",
  diff_merchant: "같은 날·같은 금액, 다른 상호",
  alias: "별칭상 같은 가게",
  no_merchant: "상호 없음",
};

export const STATUS_TEXT: Record<string, string> = {
  dept_review: "부장 승인 대기",
  chair_review: "위원장 승인 대기",
  finance_review: "재정부 확인 대기",
  check_pending: "수표 발송 대기",
  check_sent: "수표 발송됨",
  deposited: "완료",
  rejected: "반려",
  cancelled: "취소",
};

/** 1.17 ② 보조 판정 wording (6.8): a confirmation aid, never a final judgment. */
export const TXN_TEXT = {
  sameReceipt: "같은 영수증으로 보임",
  lowPassed: "같은 날·같은 금액·같은 상호, 다른 결제로 판단",
} as const;
