// Claim detail (design 8.2 청구서 상세 화면): header, receipts with images, payee, approvals, round diff,
// events, actions. Finance/admin also see contact; finance gets the duplicate-compare link.
import { useEffect, useState } from "react";
import { PATHS } from "@shared/urls";
import type { ReceiptEntry } from "@shared/types";
import { call } from "../../lib/api";
import type { MyAccount } from "../../lib/session";
import { ClaimActions, isMyTurn } from "./ClaimActions";
import { myRedirectText, useMyRedirect } from "./useMyRedirect";
import { AdminClaimTools } from "./AdminClaimTools";
import { ReceiptCards } from "./receipts";
import { OwnDuplicateComparisons } from "./OwnDuplicateComparisons";
import { DuplicateStatusBadge } from "../duplicates/DuplicateStatusBadge";
import { useTxnMatch } from "../duplicates/useTxnMatch";
import { StaffApprovalProof } from "../signatures/ApprovalProof";
import { Badge, Button, LinkButton, Notice, Section, Skeleton, StatusBadge } from "../../ui";
import {
  STAGE_LABEL,
  approvalLine,
  fmtDateTime,
  formatCents,
  redirectBadge,
  type WorkflowClaim,
} from "./format";

export interface ClaimEventView {
  id: string;
  type: string;
  round: number;
  stage: "dept" | "chair" | "finance" | null;
  actor: "claimant" | "system" | { accountId: string; holderRound: number; holderName: string | null };
  reason: string | null;
  fromStatus: string | null;
  toStatus: string | null;
  details?: Record<string, unknown> | null;
  at: number | null;
}

const NOTE_KIND_LABEL: Record<string, string> = { links_rotated: "청구인 링크 재발급" };
const eventLabel = (e: ClaimEventView) =>
  (e.type === "redirected" && e.details?.kind === "returned" && "리다이렉트 해제로 원래 부장에게 되돌림") ||
  (e.type === "note" && typeof e.details?.kind === "string" && NOTE_KIND_LABEL[e.details.kind]) || EVENT_LABEL[e.type] || e.type;

const EVENT_LABEL: Record<string, string> = {
  submitted: "제출",
  resubmitted: "다시 제출",
  approved: "승인",
  rejected: "반려",
  cancelled: "취소",
  restored: "취소 복구",
  redirected: "리다이렉트로 이동",
  reassigned: "결재자 재지정",
  check_sent: "수표 발송",
  deposit_reminder: "입금 안내",
  deposited: "입금 완료",
  payment_void: "수표 무효",
  note: "메모",
};

interface Contact {
  claimantPhone: string | null;
  claimantAddress: Address | null;
  payeeAddress: Address | null;
  effectiveAddress: Address | null;
}
interface Address {
  line1: string;
  line2?: string;
  city: string;
  state: string;
  zip: string;
}
export const fmtAddress = (a: Address | null | undefined) =>
  a ? `${a.line1}${a.line2 ? " " + a.line2 : ""}, ${a.city}, ${a.state} ${a.zip}` : "";

interface RoundDiff {
  available: boolean;
  fromRound: number;
  toRound: number;
  departmentChanged?: boolean;
  fromDepartmentCode?: string;
  toDepartmentCode?: string;
  departmentNames?: Record<string, string>;
  totalFrom?: number;
  totalTo?: number;
  previousRejection?: { stage: string; reason: string; holderName: string | null; at: number | null } | null;
  receipts?: { receiptId: string; change: "added" | "removed" | "changed" | "same"; fields: string[]; before: ReceiptEntry | null; after: ReceiptEntry | null }[];
}

const FIELD_LABEL: Record<string, string> = {
  receiptDate: "날짜",
  merchant: "상호",
  receiptAmountCents: "영수증 금액",
  allocations: "항목·사용 내역",
  claimedCents: "청구 금액",
  partialReason: "일부만 청구 이유",
  files: "사진",
  duplicateException: "중복 예외 요청",
};

export function ClaimDetail({ claim, me }: { claim: WorkflowClaim; me: MyAccount }) {
  const staffAll = me.accountType === "finance" || me.accountType === "admin";
  // 1.17 ② 보조 판정: finance only (the hook returns nothing for other roles).
  const txn = useTxnMatch(claim.id, claim.round);
  const [events, setEvents] = useState<ClaimEventView[] | null>(null);
  const [contact, setContact] = useState<Contact | null>(null);
  const [diff, setDiff] = useState<RoundDiff | null>(null);
  const [showRemoved, setShowRemoved] = useState(false);
  const [showComparison, setShowComparison] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    call<{ events: ClaimEventView[] }>("listClaimEvents", { claimId: claim.id })
      .then((r) => setEvents(r.events))
      .catch(() => setEvents([]));
  }, [claim.id, claim.status, claim.round, claim.assignee?.accountId]);
  useEffect(() => {
    if (!staffAll) return;
    call<Contact>("getClaimContact", { claimId: claim.id }).then(setContact).catch(() => setContact(null));
  }, [claim.id, staffAll]);
  useEffect(() => {
    setDiff(null);
    if (claim.round <= 1) return;
    call<RoundDiff>("getClaimRoundDiff", { claimId: claim.id }).then(setDiff).catch(() => setDiff(null));
  }, [claim.id, claim.round]);

  const redirect = redirectBadge(claim);
  const resubmission = events?.find((event) => event.type === "resubmitted" && event.round === claim.round);
  const voluntaryRevision = resubmission?.fromStatus === "dept_review" || resubmission?.fromStatus === "chair_review";
  // 8.2 본인 중복 의심 알림: receipts of this round that matched the same claimant's earlier claims.
  const ownDupCount = new Set(
    (claim.duplicateWarnings ?? []).filter((w) => w.kind === "own_strong" || w.kind === "own_weak").map((w) => w.receiptId),
  ).size;
  const canOpenOwnComparison = me.accountType !== "finance" && claim.status !== "cancelled" &&
    (claim.duplicateWarnings ?? []).some((warning) => warning.kind === "own_strong");
  // 9.14.10 F: while my department is redirected, claims left on me are "처리 대기 (위임 중)" (server refuses too).
  const myRedirect = useMyRedirect(me);
  const delegatedAway = !!myRedirect && claim.assignee?.stage === "dept" && claim.assignee.via === "normal" && claim.assignee.accountId === me.accountId;
  const myTurn = isMyTurn(claim, me) && !delegatedAway;
  const removed = diff?.receipts?.filter((r) => r.change === "removed") ?? [];
  const payee = claim.effectivePayee;
  const destination =
    payee?.delivery === "mail"
      ? staffAll
        ? contact?.effectiveAddress
          ? fmtAddress(contact.effectiveAddress)
          : "우편"
        : "우편 (주소는 재정부 확인)"
      : "교회에서 수령";

  return (
    <div className="wf-detail">
      {claim.assignee?.role === "admin_queue" && (
        <Notice tone="warn" className="wf-block">
          같은 계정이 두 단계를 승인할 수 없어 위원장 단계가 관리자 대기열에 있습니다. 관리자가 다른 위원회 위원장에게 재지정합니다.
        </Notice>
      )}

      {delegatedAway && myRedirect && (
        <Notice tone="info" className="wf-block" title="처리 대기 (위임 중)">
          {myRedirectText(myRedirect)}. 위임이 풀리거나 관리자가 재지정하면 처리할 수 있습니다.
        </Notice>
      )}

      {ownDupCount > 0 && (
        <Notice tone="error" live className="wf-block wf-own-dup-banner">
          본인 중복 의심 영수증 {ownDupCount}개 — 같은 청구자의 이전 청구와 날짜·금액이 같습니다. 신청자가 계속 청구했습니다.
        </Notice>
      )}
      {claim.ownDupCheck?.round === claim.round && claim.ownDupCheck.status === "unchecked" && (
        <p className="muted">본인 비교 미확인: 제출 때 같은 청구자의 이전 청구와 비교하지 못했습니다.</p>
      )}

      <Section>
        {/* Head (8.3.4 ⑫): claim number 28px + status badge + duplicate state badge. */}
        <div className="wf-head">
          <h1 className="wf-claimno">{claim.claimNo}</h1>
          <StatusBadge status={claim.status} />
          {claim.round > 1 && <Badge tone="wait">{voluntaryRevision ? "수정 재제출" : "재제출"} ({claim.round}회차)</Badge>}
          {redirect && <Badge tone="info">{redirect}</Badge>}
          {/* Scan state + exception count for everyone; confirmation counts and the compare link for finance (6.8, 10.2). */}
          <DuplicateStatusBadge claimId={claim.id} claim={claim} />
          <span className="spacer" />
          <LinkButton variant="text" className="no-print" to={PATHS.approverPrint(claim.id)}>인쇄</LinkButton>
        </div>
        {/* Three summary lines: department, claimant, total. */}
        <dl className="wf-summary">
          <div>
            <dt>부서</dt>
            <dd>{claim.committeeName} / {claim.departmentName}</dd>
          </div>
          <div>
            <dt>청구인</dt>
            <dd>
              {claim.claimant.nameKo} ({claim.claimant.nameEn}) · {claim.claimant.email}
              {staffAll && contact?.claimantPhone ? ` · ${contact.claimantPhone}` : ""}
            </dd>
          </div>
          <div>
            <dt>합계</dt>
            <dd><strong className="wf-total">{formatCents(claim.totalCents)}</strong> (영수증 {claim.entries.length}장)</dd>
          </div>
        </dl>
        <p className="muted wf-meta">
          제출 {fmtDateTime(claim.submittedAt)}
          {claim.assignee && claim.assignee.role !== "admin_queue" && (
            <>
              {" · 지금 담당 "}
              {STAGE_LABEL[claim.assignee.stage]}
              {claim.assignee.accountId ? ` (${claim.assignee.accountId})` : ""}
              {claim.assignee.via === "reassign" ? " · 관리자 재지정" : ""}
            </>
          )}
        </p>
        {canOpenOwnComparison && (
          <Button onClick={() => setShowComparison((open) => !open)} aria-expanded={showComparison}>중복 비교</Button>
        )}
      </Section>
      {showComparison && canOpenOwnComparison && <OwnDuplicateComparisons key={`${claim.id}:${claim.round}`} claim={claim} />}

      {claim.rejection && claim.status === "rejected" && (
        <Notice tone="error" className="wf-block" title={<>반려 사유 ({STAGE_LABEL[claim.rejection.stage] ?? ""} · {claim.rejection.holderName ?? claim.rejection.accountId})</>}>
          <p>{claim.rejection.reason}</p>
        </Notice>
      )}

      {diff?.available && (
        <Section title={`이전 회차(${diff.fromRound}회차)와 비교`} level={3}>
          {diff.previousRejection && (
            <p>
              지난 반려 사유: <strong>{diff.previousRejection.reason}</strong>
            </p>
          )}
          {diff.departmentChanged && (
            <p>
              부서 변경: {diff.departmentNames?.[diff.fromDepartmentCode!] ?? diff.fromDepartmentCode} →{" "}
              {diff.departmentNames?.[diff.toDepartmentCode!] ?? diff.toDepartmentCode}
            </p>
          )}
          {diff.totalFrom !== diff.totalTo && (
            <p>
              합계: {formatCents(diff.totalFrom ?? 0)} → {formatCents(diff.totalTo ?? 0)}
            </p>
          )}
          <ul className="wf-diff-list">
            {diff.receipts
              ?.filter((r) => r.change !== "same")
              .map((r) => (
                <li key={r.receiptId} className={`wf-diff-${r.change}`}>
                  {r.change === "added" && `새 영수증: ${r.after?.receiptDate} ${r.after?.merchant ?? "상호 없음"} ${formatCents(r.after?.claimedCents ?? 0)}`}
                  {r.change === "removed" && `뺀 영수증: ${r.before?.receiptDate} ${r.before?.merchant ?? "상호 없음"} ${formatCents(r.before?.claimedCents ?? 0)}`}
                  {r.change === "changed" &&
                    `바뀐 영수증: ${r.after?.receiptDate} ${r.after?.merchant ?? "상호 없음"} — ${r.fields.map((f) => FIELD_LABEL[f] ?? f).join(", ")}`}
                </li>
              ))}
          </ul>
          {diff.receipts?.every((r) => r.change === "same") && !diff.departmentChanged && <p className="muted">영수증 내용은 바뀌지 않았습니다.</p>}
        </Section>
      )}
      {claim.round > 1 && diff && !diff.available && (
        <p className="muted">이전 회차는 볼 권한이 없어 비교할 수 없습니다.</p>
      )}

      <Section title="영수증" className="wf-receipts-section">
        <ReceiptCards
          claimId={claim.id}
          round={claim.round}
          entries={claim.entries}
          warnings={claim.duplicateWarnings}
          txn={txn}
        />
        <div className="wf-claim-total">
          <strong>청구 합계 {formatCents(claim.totalCents)}</strong>
        </div>
        {removed.length > 0 && diff && (
          <div className="wf-removed">
            <Button variant="text" onClick={() => setShowRemoved((v) => !v)} aria-expanded={showRemoved}>
              이전 회차에서 뺀 영수증 {removed.length}장 {showRemoved ? "접기" : "펼치기"}
            </Button>
            {showRemoved && (
              <ReceiptCards claimId={claim.id} round={diff.fromRound} entries={removed.map((r) => r.before!)} />
            )}
          </div>
        )}
      </Section>

      {/* Check information (payee box). */}
      <Section className="wf-payee">
        <strong>실제 수표 정보</strong>
        <br />
        수표 수취인: {payee?.nameEn} / 보낼 곳: {destination}
      </Section>

      {/* History (approvals + events), collapsed (8.3.4 ⑫). */}
      <details className="ui-section wf-history" onToggle={(event) => setHistoryOpen(event.currentTarget.open)}>
        <summary>진행 기록</summary>
        <h2 className="wf-history-title">결재 이력</h2>
        {(["dept", "chair", "finance"] as const).map((s) => (
          <div key={s} className="row wf-approval-line">
            <strong>{STAGE_LABEL[s]}</strong>
            <span>{claim.approvals?.[s] ? approvalLine(claim.approvals[s]) : <span className="muted">—</span>}</span>
            {historyOpen && s !== "finance" && claim.approvals?.[s] && <StaffApprovalProof
              key={`${claim.id}:${claim.round}:${claim.restoreNo}:${claim.status}:${claim.assignee?.accountId}:${s}`}
              target={{ claimId: claim.id, round: claim.round, restoreNo: claim.restoreNo ?? 0, stage: s }} />}
          </div>
        ))}
        <h2 className="wf-history-title">기록</h2>
        {events === null ? (
          <Skeleton rows={2} />
        ) : (
          <ul className="wf-events">
            {events.map((e) => (
              <li key={e.id}>
                <span className="muted">{fmtDateTime(e.at ?? 0)}</span> · {e.round}회차 · {eventLabel(e)}
                {e.stage ? ` (${STAGE_LABEL[e.stage]})` : ""} ·{" "}
                {typeof e.actor === "string" ? (e.actor === "claimant" ? "청구인" : "시스템") : `${e.actor.accountId}${e.actor.holderName ? " " + e.actor.holderName : ""}`}
                {e.reason ? ` — ${e.reason}` : ""}
                {historyOpen && e.type === "approved" && (e.stage === "dept" || e.stage === "chair") &&
                  (e.round !== claim.round || (e.details?.restoreNo ?? 0) !== (claim.restoreNo ?? 0) || !claim.approvals?.[e.stage]) &&
                  <StaffApprovalProof target={{
                    claimId: claim.id, round: e.round,
                    restoreNo: typeof e.details?.restoreNo === "number" ? e.details.restoreNo : 0, stage: e.stage,
                  }} />}
              </li>
            ))}
            {events.length === 0 && <li className="muted">기록이 없습니다.</li>}
          </ul>
        )}
      </details>

      {me.accountType === "admin" && <AdminClaimTools claim={claim} />}

      <ClaimActions key={`${claim.id}:${me.accountId}`} claim={claim} me={me} canAct={myTurn} />
    </div>
  );
}
