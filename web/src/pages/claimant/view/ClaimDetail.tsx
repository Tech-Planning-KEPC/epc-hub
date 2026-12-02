// 개인 조회 화면 (design 8.1, 8.3.4 ⑦, 8.3.4-1 ⑦). Used for a mail link (/claim/view#t=…, source "mail") and for a
// row of 내 청구 목록 (source "list": the token was handed over in memory and never appears in the address bar).
// Opening it changes nothing. Receipt URLs are fetched on demand and never kept.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ClaimStatus } from "@shared/constants";
import { PATHS } from "@shared/urls";
import { formatCents } from "@shared/money";
import { call, ApiError } from "../../../lib/api";
import { Badge, Button, CLAIM_STATUS_LABEL, CLAIM_STATUS_TONE, Icon, LinkButton, Notice, Section, Skeleton, Steps, stepIndexForStatus } from "../../../ui";
import { tokenHref } from "../lib/hashToken";
import { eventText, fmtTime } from "../lib/labels";
import { anyDeviceSecrets, forgetDeviceSecret } from "../lib/local";
import { isExpired, msLeft, stepsLabel } from "./model";

export interface MyClaim {
  claimId: string;
  claimNo: string;
  status: ClaimStatus;
  round: number;
  committeeName: string;
  departmentName: string;
  totalCents: number;
  entries: {
    receiptId: string;
    receiptDate: string;
    merchant: string | null;
    noMerchant: boolean;
    receiptAmountCents: number;
    claimedCents: number;
    partialReason: string | null;
    allocations: { itemCode: string; itemName: string; description: string; amountCents: number }[];
    files: { fileId: string; contentType: string | null; pages: number | null }[];
  }[];
  claimant: { nameKo: string; nameEn: string; email: string; delivery: string };
  effectivePayee: { nameEn: string; delivery: string };
  effectiveAddress: { line1: string; line2?: string; city: string; state: string; zip: string } | null;
  rejection: { stage: string; reason: string; at: number } | null;
  cancelled: { byClaimant: boolean; reason: string | null; at: number | null } | null;
  timeline: { type: string; round: number; stage: string | null; at: number | null; name: string | null; reason: string | null }[];
  payment: { checkNumber: string; issuedDate: string; status: string; delivery: string | null } | null;
  /** Set only for a list-origin token: when the list and everything opened from it expire (ms). */
  listExpiresAt?: number | null;
  actions: { canRevise: boolean; lastChance: boolean; roundsLeft: number; editToken: string | null; cancelToken: string | null; depositToken: string | null };
}

/** Status badge that also carries the legacy `.badge` class (E2E: `.badge` with "완료"). */
export function ClaimBadge({ status }: { status: ClaimStatus }) {
  return <span className={`ui-badge badge ${CLAIM_STATUS_TONE[status] ?? "cancelled"}`}>{CLAIM_STATUS_LABEL[status] ?? status}</span>;
}

/** Reasons that mean the list-origin token ran out (or the list was replaced). */
const LIST_GONE = new Set(["lookup_expired", "link_invalid", "link_revoked"]);

interface Props {
  token: string;
  source: "mail" | "list";
  /** List origin: "← 목록". */
  onBack?: () => void;
  /** List origin: the list's time is up (the page clears everything and shows the 만료 안내). */
  onListExpired?: () => void;
  /** List origin: the list's expiry, known before the detail loads. */
  listExpiresAt?: number;
  /** Mail origin: rendered under an error (e.g. [이메일로 링크 받기]). */
  errorExtra?: ReactNode;
}

export function ClaimDetail({ token, source, onBack, onListExpired, listExpiresAt, errorExtra }: Props) {
  const [claim, setClaim] = useState<MyClaim | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [fileErr, setFileErr] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [forgot, setForgot] = useState(false);
  const [hasDevice] = useState(() => anyDeviceSecrets().length > 0);
  const alive = useRef(true);
  const expiredRef = useRef(onListExpired);
  expiredRef.current = onListExpired;

  const expiry = source === "list" ? (claim?.listExpiresAt ?? listExpiresAt ?? null) : null;

  useEffect(() => {
    alive.current = true;
    call<MyClaim>("getMyClaim", { token })
      .then((c) => {
        if (!alive.current) return;
        if (source === "list" && isExpired(c.listExpiresAt ?? listExpiresAt)) return expiredRef.current?.();
        setClaim(c);
      })
      .catch((e) => {
        if (!alive.current) return;
        if (source === "list" && e instanceof ApiError && LIST_GONE.has(e.reason)) return expiredRef.current?.();
        setErr(e instanceof ApiError ? e.message : "청구서를 불러오지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
      });
    return () => {
      alive.current = false;
    };
  }, [token, source, listExpiresAt]);

  // List origin: at the list's expiry the page drops this detail and every token it holds.
  useEffect(() => {
    if (expiry == null) return;
    const t = setTimeout(() => expiredRef.current?.(), msLeft(expiry));
    return () => clearTimeout(t);
  }, [expiry]);

  async function openFile(fileId: string) {
    setFileErr(null);
    // Open the tab synchronously (popup blockers), then point it at the short-lived URL.
    const w = window.open("about:blank", "_blank");
    if (w) w.opener = null;
    try {
      const r = await call<{ url: string }>("getMyReceiptUrl", { token, fileId });
      if (w) w.location.href = r.url;
      else window.location.href = r.url;
    } catch (e) {
      w?.close();
      if (source === "list" && e instanceof ApiError && LIST_GONE.has(e.reason)) return expiredRef.current?.();
      if (alive.current) setFileErr(e instanceof ApiError ? e.message : "영수증을 열지 못했습니다.");
    }
  }

  async function forgetDevice() {
    await Promise.all(anyDeviceSecrets().map((deviceSecret) => call("forgetDevice", { deviceSecret }).catch(() => undefined)));
    forgetDeviceSecret();
    if (alive.current) setForgot(true);
  }

  const back = onBack ? (
    <button type="button" className="btn text view-back" onClick={onBack}>
      <Icon name="arrow-left" /> 목록
    </button>
  ) : null;

  if (err) {
    return (
      <div className="view-detail">
        {back}
        <Notice tone="error" live>{err}</Notice>
        {errorExtra}
      </div>
    );
  }
  if (!claim) {
    return (
      <div className="view-detail">
        {back}
        <Skeleton rows={4} label="청구서를 불러오는 중" />
      </div>
    );
  }

  const c = claim;
  const stepIdx = stepIndexForStatus(c.status);
  const label = stepsLabel(c.status);
  return (
    <div className="view-detail">
      {back}

      <div className="view-head">
        <strong className="view-claimno">{c.claimNo}</strong>
        <ClaimBadge status={c.status} />
        {c.round > 1 && <Badge tone="cancelled">{c.round}회차</Badge>}
      </div>

      {c.status === "deposited" ? <Steps status="deposited" /> : stepIdx != null && label && <Steps current={stepIdx} label={label} />}

      {c.status === "rejected" && c.rejection && (
        <Notice tone="error" title="반려 사유" className="view-action">
          <p className="view-reason">{c.rejection.reason}</p>
          {c.actions.lastChance && <p className="view-strong">다음 제출이 마지막 기회입니다.</p>}
          {!c.actions.canRevise && <p>더 수정할 수 없습니다. 취소만 할 수 있습니다.</p>}
          <div className="view-action-buttons">
            {c.actions.editToken && (
              <LinkButton variant="primary" to={tokenHref(PATHS.claimEdit, c.actions.editToken)}>수정해서 다시 제출</LinkButton>
            )}
            {c.actions.cancelToken && (
              <LinkButton variant="danger" to={tokenHref(PATHS.claimCancel, c.actions.cancelToken)}>청구 취소</LinkButton>
            )}
          </div>
        </Notice>
      )}

      {c.actions.depositToken && c.payment && (
        <Notice tone="info" title="수표를 보냈어요" className="view-action">
          <p>수표 번호 <strong>{c.payment.checkNumber}</strong> · 이 청구 <strong>{formatCents(c.totalCents)}</strong></p>
          <p>은행에 입금하셨으면 눌러 주세요.</p>
          <div className="view-action-buttons">
            <LinkButton variant="primary" to={tokenHref(PATHS.claimDeposit, c.actions.depositToken)}>디파짓 완료</LinkButton>
          </div>
        </Notice>
      )}

      {c.payment?.status === "void" && c.status !== "deposited" && (
        <Notice tone="warn">수표가 무효 처리되었습니다. 새 수표를 보내면 메일로 알려 드립니다.</Notice>
      )}

      {c.status === "cancelled" && (
        <Notice tone="info">
          취소된 청구입니다.{c.cancelled?.reason ? ` (${c.cancelled.reason})` : ""}
        </Notice>
      )}

      <Section className="view-summary">
        <div className="view-total">청구 합계 <strong>{formatCents(c.totalCents)}</strong></div>
        <div className="muted">{c.committeeName} · {c.departmentName}</div>
        {c.payment && (
          <div className="muted">
            수표 {c.payment.checkNumber} · 발행일 {c.payment.issuedDate} ·{" "}
            {c.payment.status === "void" ? "무효 처리됨" : c.payment.status === "deposited" ? "디파짓 완료" : c.payment.delivery === "mail" ? "우편 발송" : "교회에서 수령"}
          </div>
        )}
        <hr className="ui-divider" />
        <dl className="view-dl">
          <dt>청구인</dt>
          <dd>{c.claimant.nameKo} ({c.claimant.nameEn}) · {c.claimant.email}</dd>
          <dt>수표 받는 분</dt>
          <dd>
            {c.effectivePayee.nameEn} ·{" "}
            {c.effectivePayee.delivery === "pickup"
              ? "교회에서 받기"
              : c.effectiveAddress
                ? `${c.effectiveAddress.line1}${c.effectiveAddress.line2 ? ", " + c.effectiveAddress.line2 : ""}, ${c.effectiveAddress.city}, ${c.effectiveAddress.state} ${c.effectiveAddress.zip}`
                : "우편"}
          </dd>
        </dl>
      </Section>

      <Section title="영수증">
        {fileErr && <Notice tone="error" live>{fileErr}</Notice>}
        <ul className="view-receipts">
          {c.entries.map((e, i) => (
            <li key={e.receiptId}>
              <div className="view-receipt-top">
                <span className="view-receipt-main">
                  <span className="muted">{e.receiptDate}</span>
                  <span className="view-merchant">{e.noMerchant ? "[상호 없음]" : e.merchant}</span>
                </span>
                <strong className="view-amount">{formatCents(e.claimedCents)}</strong>
              </div>
              <ul className="view-allocs">
                {e.allocations.map((a, j) => (
                  <li key={j}>{a.itemCode} {a.itemName} — {a.description} {formatCents(a.amountCents)}</li>
                ))}
              </ul>
              {e.partialReason && <div className="muted">일부만 청구 (영수증 {formatCents(e.receiptAmountCents)}): {e.partialReason}</div>}
              {e.files.length > 0 && (
                <div className="view-files" aria-label={`영수증 ${i + 1} 파일`}>
                  {e.files.map((f, k) => (
                    <Button key={f.fileId} variant="text" onClick={() => void openFile(f.fileId)}>
                      {f.contentType === "application/pdf" ? `PDF ${k + 1}` : `사진 ${k + 1}`} 보기
                    </Button>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      </Section>

      <Section className="view-history">
        <button type="button" className="btn text view-history-toggle" aria-expanded={historyOpen} onClick={() => setHistoryOpen((o) => !o)}>
          {historyOpen ? "기록 접기 ▾" : "기록 보기 ▸"}
        </button>
        {historyOpen && (
          <ul className="timeline">
            {c.timeline.map((t, i) => (
              <li key={i}>
                <span className="muted">{fmtTime(t.at)}</span> <strong>{eventText(t.type, t.stage)}</strong>
                {t.name && <span> · {t.name}</span>}
                {t.round > 1 && <span className="muted"> ({t.round}회차)</span>}
                {t.reason && <div className="muted">사유: {t.reason}</div>}
              </li>
            ))}
          </ul>
        )}
      </Section>

      {hasDevice && !forgot && (
        <button type="button" className="btn text view-small-link" onClick={() => void forgetDevice()}>이 기기 잊기</button>
      )}
      {forgot && <p className="ok view-small">이 기기에 기억된 이메일 확인을 지웠습니다.</p>}
    </div>
  );
}
