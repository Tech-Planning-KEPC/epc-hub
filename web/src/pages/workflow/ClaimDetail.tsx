// Claim detail (design 8.2 청구서 상세 화면): header, receipts with images, payee, approvals, round diff,
// events, actions. Finance/admin also see contact; finance gets the duplicate-compare link.
import { Suspense, lazy, useEffect, useState, type ComponentType } from "react";
import { Link } from "react-router-dom";
import { PATHS } from "@shared/urls";
import type { ReceiptEntry } from "@shared/types";
import { call } from "../../lib/api";
import type { MyAccount } from "../../lib/session";
import { ClaimActions, isMyTurn } from "./ClaimActions";
import { AdminClaimTools } from "./AdminClaimTools";
import { ReceiptCards } from "./receipts";
import {
  STAGE_LABEL,
  STATUS_BADGE,
  STATUS_LABEL,
  approvalLine,
  fmtDateTime,
  formatCents,
  redirectBadge,
  type WorkflowClaim,
} from "./format";

// The duplicates module provides this badge; loaded lazily and skipped if the file is absent.
const badgeModules = import.meta.glob("../duplicates/DuplicateStatusBadge.tsx");
const badgeLoader = Object.values(badgeModules)[0];
const DuplicateStatusBadge = badgeLoader
  ? lazy(async () => {
      const m = (await badgeLoader()) as { default?: ComponentType<any>; DuplicateStatusBadge?: ComponentType<any> };
      return { default: (m.DuplicateStatusBadge ?? m.default ?? (() => null)) as ComponentType<any> };
    })
  : null;

export interface ClaimEventView {
  id: string;
  type: string;
  round: number;
  stage: "dept" | "chair" | "finance" | null;
  actor: "claimant" | "system" | { accountId: string; holderRound: number; holderName: string | null };
  reason: string | null;
  fromStatus: string | null;
  toStatus: string | null;
  at: number | null;
}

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
  deposit_reminder: "디파짓 안내",
  deposited: "디파짓 완료",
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
  const [events, setEvents] = useState<ClaimEventView[] | null>(null);
  const [contact, setContact] = useState<Contact | null>(null);
  const [diff, setDiff] = useState<RoundDiff | null>(null);
  const [showRemoved, setShowRemoved] = useState(false);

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
  const myTurn = isMyTurn(claim, me);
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
    <div className={myTurn ? "has-action-bar" : undefined}>
      {myTurn && <ClaimActions claim={claim} me={me} />}
      {claim.assignee?.role === "admin_queue" && (
        <p className="card warn">
          같은 계정이 두 단계를 승인할 수 없어 위원장 단계가 관리자 대기열에 있습니다. 관리자가 다른 위원회 위원장에게 재지정합니다.
        </p>
      )}

      <div className="card">
        <div className="row">
          <h1 style={{ margin: 0 }}>{claim.claimNo}</h1>
          <span className={`badge ${STATUS_BADGE[claim.status]}`}>{STATUS_LABEL[claim.status]}</span>
          {claim.round > 1 && <span className="badge warn">재제출 ({claim.round}회차)</span>}
          {redirect && <span className="badge">{redirect}</span>}
          {DuplicateStatusBadge && me.accountType === "finance" && (
            <Suspense fallback={null}>
              <DuplicateStatusBadge claimId={claim.id} claim={claim} />
            </Suspense>
          )}
          <span className="spacer" />
          <Link className="btn ghost no-print" to={PATHS.approverPrint(claim.id)}>인쇄</Link>
        </div>
        <dl className="wf-kv" style={{ marginTop: "0.75rem" }}>
          <dt>분류</dt>
          <dd>{claim.committeeName} / {claim.departmentName}</dd>
          <dt>합계</dt>
          <dd><strong>{formatCents(claim.totalCents)}</strong> (영수증 {claim.entries.length}장)</dd>
          <dt>청구인</dt>
          <dd>
            {claim.claimant.nameKo} ({claim.claimant.nameEn}) · {claim.claimant.email}
            {staffAll && contact?.claimantPhone ? ` · ${contact.claimantPhone}` : ""}
          </dd>
          <dt>제출</dt>
          <dd>{fmtDateTime(claim.submittedAt)}</dd>
          {claim.assignee && claim.assignee.role !== "admin_queue" && (
            <>
              <dt>지금 담당</dt>
              <dd>
                {STAGE_LABEL[claim.assignee.stage]}
                {claim.assignee.accountId ? ` (${claim.assignee.accountId})` : ""}
                {claim.assignee.via === "reassign" ? " · 관리자 재지정" : ""}
              </dd>
            </>
          )}
        </dl>
        <p className="card" style={{ marginTop: "0.75rem", background: "#f8fafc" }}>
          <strong>실제 수표 정보</strong>
          <br />
          수표 수취인: {payee?.nameEn} / 보낼 곳: {destination}
        </p>
        {me.accountType === "finance" && claim.status === "finance_review" && (
          <Link className="btn" to={PATHS.financeDuplicates(claim.id)}>중복 비교 화면</Link>
        )}
      </div>

      {claim.rejection && claim.status === "rejected" && (
        <div className="card">
          <strong className="error">반려 사유</strong> ({STAGE_LABEL[claim.rejection.stage] ?? ""} · {claim.rejection.holderName ?? claim.rejection.accountId})
          <p style={{ margin: "0.25rem 0 0" }}>{claim.rejection.reason}</p>
        </div>
      )}

      {diff?.available && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>이전 회차({diff.fromRound}회차)와 비교</h3>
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
          <ul>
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
        </div>
      )}
      {claim.round > 1 && diff && !diff.available && (
        <p className="muted">이전 회차는 볼 권한이 없어 비교할 수 없습니다.</p>
      )}

      <h2>영수증</h2>
      <ReceiptCards claimId={claim.id} round={claim.round} entries={claim.entries} warnings={claim.duplicateWarnings} />
      <div className="row" style={{ marginTop: "0.5rem" }}>
        <span className="spacer" />
        <strong>청구 합계 {formatCents(claim.totalCents)}</strong>
      </div>
      {removed.length > 0 && diff && (
        <div style={{ marginTop: "0.75rem" }}>
          <button className="btn ghost" onClick={() => setShowRemoved((v) => !v)}>
            이전 회차에서 뺀 영수증 {removed.length}장 {showRemoved ? "접기" : "펼치기"}
          </button>
          {showRemoved && (
            <ReceiptCards claimId={claim.id} round={diff.fromRound} entries={removed.map((r) => r.before!)} />
          )}
        </div>
      )}

      <h2>결재 이력</h2>
      <div className="card">
        {(["dept", "chair", "finance"] as const).map((s) => (
          <div key={s} className="row">
            <strong style={{ minWidth: "4rem" }}>{STAGE_LABEL[s]}</strong>
            <span>{claim.approvals?.[s] ? approvalLine(claim.approvals[s]) : <span className="muted">—</span>}</span>
          </div>
        ))}
      </div>

      <h2>기록</h2>
      {events === null ? (
        <p className="muted">불러오는 중…</p>
      ) : (
        <ul className="wf-events card">
          {events.map((e) => (
            <li key={e.id}>
              <span className="muted">{fmtDateTime(e.at ?? 0)}</span> · {e.round}회차 · {EVENT_LABEL[e.type] ?? e.type}
              {e.stage ? ` (${STAGE_LABEL[e.stage]})` : ""} ·{" "}
              {typeof e.actor === "string" ? (e.actor === "claimant" ? "청구인" : "시스템") : `${e.actor.accountId}${e.actor.holderName ? " " + e.actor.holderName : ""}`}
              {e.reason ? ` — ${e.reason}` : ""}
            </li>
          ))}
          {events.length === 0 && <li className="muted">기록이 없습니다.</li>}
        </ul>
      )}

      {me.accountType === "admin" && <AdminClaimTools claim={claim} />}
    </div>
  );
}
