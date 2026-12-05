import { ApiError, call } from "../../lib/api";

export const SIGNATURE_SETTINGS_PATH = "/admin/signatures";
export type SignatureStage = "dept" | "chair";
export type SignatureMode = "legacy" | "required" | "outage";
export type SignatureSource = { kind: "direct"; pngBase64: string } | { kind: "saved"; signatureId: string };
export interface ModeSettings { mode: SignatureMode; generation: number; restoreHold: boolean }
export interface ApprovalTarget { claimId: string; round: number; stage: SignatureStage }
export interface ApprovalReturnTarget extends ApprovalTarget {
  restoreNo: number;
  assignmentVersion: number;
  accountId: string;
  holderRound: number;
}

export function approvalReturnTarget(value: unknown): ApprovalReturnTarget | null {
  if (typeof value !== "object" || value === null) return null;
  const { claimId, stage, round, restoreNo, assignmentVersion, accountId, holderRound } = value as Partial<ApprovalReturnTarget>;
  if (typeof claimId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(claimId) ||
    (stage !== "dept" && stage !== "chair") || typeof accountId !== "string" || !accountId ||
    typeof round !== "number" || !Number.isSafeInteger(round) || round <= 0 ||
    typeof restoreNo !== "number" || !Number.isSafeInteger(restoreNo) || restoreNo < 0 ||
    typeof assignmentVersion !== "number" || !Number.isSafeInteger(assignmentVersion) || assignmentVersion < 0 ||
    typeof holderRound !== "number" || !Number.isSafeInteger(holderRound) || holderRound < 0) return null;
  return { claimId, stage, round, restoreNo, assignmentVersion, accountId, holderRound };
}

export function checkApprovalReturn(target: ApprovalReturnTarget) {
  return call<ModeSettings>("getClaimApprovalResume", target);
}

export interface ApprovalContact {
  name: string | null;
  email: string | null;
  phone: string | null;
  emailSource?: "notification" | "role" | "personal" | null;
}
export interface PreparedApproval {
  operationId: string;
  mode: SignatureMode;
  generation: number;
  expiresAt: number;
  claimNo: string;
  round: number;
  restoreNo: number;
  stage: SignatureStage;
  committeeName: string;
  departmentName: string;
  receiptCount: number;
  totalCents: number;
  contact: ApprovalContact;
  pngBase64?: string;
}
export interface SignatureItem { signatureId: string; alias: string | null; createdAt: number; pngBase64: string }
export interface SignatureLibrary {
  items: SignatureItem[];
  canAdd?: boolean;
  ai: { enabled: boolean; noticeVersion: string; agreed: boolean };
}
export function loadSignatureMode() {
  return call<ModeSettings>("getClaimApprovalMode", {});
}
export function loadSignatureLibrary() {
  return call<SignatureLibrary>("listMySignatures", {});
}
export interface ApprovalProof {
  status: "legacy" | "signed" | "outage" | "deleted" | "unavailable";
  allowed?: boolean;
  wasOutage?: boolean;
  pngBase64?: string;
  contact?: ApprovalContact;
}
export type ProofTarget = ApprovalTarget & { restoreNo: number };
export function getApprovalProof(target: ProofTarget, kind: "status" | "image" | "contact") {
  return call<ApprovalProof>("getClaimApprovalProofs", { ...target, kind });
}
export function pngDataUrl(data: string) {
  return "data:image/png;base64," + data;
}

const refreshErrors: Record<string, string> = {
  signature_mode_changed: "서명 설정이 변경되었습니다. 현재 방식으로 다시 확인해 주세요.",
  signature_prepare_required: "승인 내용을 다시 확인해 주세요.",
  signature_preparation_stale: "승인 준비가 만료되었거나 청구가 바뀌었습니다. 현재 내용을 다시 확인해 주세요.",
  signature_contact_changed: "승인자 연락처가 바뀌었습니다. 최신 정보를 다시 확인해 주세요.",
  signature_saved_missing: "저장한 서명을 사용할 수 없습니다. 내 서명을 다시 확인해 주세요.",
  signature_registration_required: "사용할 서명이 없습니다. 내 서명에서 먼저 등록해 주세요.",
  delegated_away: "이 청구가 위임되었습니다. 현재 담당자를 확인해 주세요.",
  signature_restore_hold: "자료 복원 검증 중입니다. 서명 기능은 검증 뒤 다시 사용할 수 있습니다.",
  claim_changed: "청구가 바뀌었습니다. 현재 내용을 다시 확인해 주세요.",
  not_pending: "청구가 승인 대기 상태에서 변경되었습니다. 진행 기록을 확인해 주세요.",
  not_assignee: "이 청구의 담당자가 변경되었습니다.",
};
const errors: Record<string, string> = {
  ...refreshErrors,
  signature_mode_transition: "지금 선택할 수 없는 승인 방식입니다. 현재 방식을 확인해 주세요.",
  signature_image_blank: "서명 입력이 비어 있습니다. 다시 써 주세요.",
  signature_image_invalid: "서명 이미지를 읽을 수 없습니다. 다시 입력해 주세요.",
  signature_image_too_complex: "이미지가 너무 복잡합니다. 서명을 다시 써 주세요.",
  signature_holder_unavailable: "지금 담당 회차의 서명 자료를 이용할 수 없습니다.",
  signature_library_unavailable: "내 서명 자료를 이용할 수 없습니다.",
  signature_library_limit: "서명은 최대 5개 저장할 수 있습니다.",
  signature_deletion_pending: "서명 삭제를 확인하는 중입니다. 다시 시도해 주세요.",
  signature_notice_changed: "AI 처리 안내가 갱신되었습니다. 내 서명을 다시 불러온 뒤 최신 안내를 확인해 주세요.",
  signature_ai_disabled: "AI 서명 추출 사용이 중지되었습니다. 화면에 직접 서명해 주세요.",
  signature_ai_unavailable: "현재 AI 서명 추출을 이용할 수 없습니다. 화면에 직접 서명해 주세요.",
  signature_ai_quota: "AI 서명 추출 한도에 도달했습니다. 화면에 직접 서명할 수 있습니다.",
  signature_extraction_timeout: "서명 추출 시간이 초과되었습니다. 다시 시도하거나 직접 서명해 주세요.",
  signature_extraction_expired: "서명 미리보기 기한이 지났습니다. 다시 사진을 확인하고 추출해 주세요.",
  signature_extraction_unsuitable: "서명 전체를 또렷하게 확인하지 못했습니다. 사진의 모서리를 조정해 획에 여백을 남기고 주변 글씨나 선을 빼 주세요. 그래도 안 되면 다시 찍어 주세요.",
};
export function signatureReason(reason: string | undefined, fallback: string) {
  return reason ? errors[reason] ?? fallback : fallback;
}
export function signatureError(error: unknown, fallback: string) {
  return error instanceof ApiError ? signatureReason(error.reason, fallback) : fallback;
}
export function approvalNeedsRefresh(error: unknown) {
  return error instanceof ApiError && Object.hasOwn(refreshErrors, error.reason);
}
