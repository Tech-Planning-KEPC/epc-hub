// /claim/view#t=<view token> — 개인 조회 화면 (design.md 8.1). Opening the link changes nothing; the token is removed
// from the address bar right away and never leaves this page except in calls to our own functions.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { formatCents } from "@shared/money";
import { call, ApiError } from "../../lib/api";
import { useHashToken, tokenHref } from "./lib/hashToken";
import { STATUS_TEXT, STEPS, STEP_TEXT, eventText, fmtTime } from "./lib/labels";
import { anyDeviceSecrets, forgetDeviceSecret } from "./lib/local";
import { RequestLinks } from "./components/RequestLinks";
import { KakaoNotice } from "./components/KakaoNotice";

export interface MyClaim {
  claimId: string;
  claimNo: string;
  status: string;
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
  actions: { canRevise: boolean; lastChance: boolean; roundsLeft: number; editToken: string | null; cancelToken: string | null; depositToken: string | null };
}

function Progress({ status }: { status: string }) {
  const idx = STEPS.indexOf(status as (typeof STEPS)[number]);
  if (idx < 0) return null;
  return (
    <ol className="claim-steps">
      {STEP_TEXT.map((t, i) => (
        <li key={t} className={i < idx ? "done" : i === idx ? "now" : ""}>{t}</li>
      ))}
    </ol>
  );
}

export default function ClaimViewPage() {
  const token = useHashToken();
  const [claim, setClaim] = useState<MyClaim | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [fileErr, setFileErr] = useState<string | null>(null);
  const [forgot, setForgot] = useState(false);

  useEffect(() => {
    if (!token) return;
    call<MyClaim>("getMyClaim", { token })
      .then(setClaim)
      .catch((e) => setErr(e instanceof ApiError ? e.message : "청구서를 불러오지 못했습니다. 잠시 뒤 다시 시도해 주세요."));
  }, [token]);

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
      setFileErr(e instanceof ApiError ? e.message : "영수증을 열지 못했습니다.");
    }
  }

  async function forgetDevice() {
    await Promise.all(anyDeviceSecrets().map((deviceSecret) => call("forgetDevice", { deviceSecret }).catch(() => undefined)));
    forgetDeviceSecret();
    setForgot(true);
  }

  const c = claim;
  return (
    <main className="page narrow claimant-page">
      <h1>내 청구 확인</h1>
      <KakaoNotice />
      {!token && <p className="muted">이메일로 받은 조회 링크로 들어오면 청구서 진행 상황을 볼 수 있습니다.</p>}
      {err && <div className="card error">{err}</div>}

      {c && (
        <div className="stack">
          {c.actions.depositToken && (
            <section className="card deposit-callout stack">
              <strong>수표가 발송되었습니다</strong>
              <p style={{ margin: 0 }}>
                수표를 은행에 입금하셨으면 눌러 주세요. 누르기 전까지 안내 메일이 계속 가고, 발송 30일이 지나면 새 청구를 할 수 없습니다.
              </p>
              <Link className="btn primary big" to={tokenHref(PATHS.claimDeposit, c.actions.depositToken)}>디파짓 완료</Link>
            </section>
          )}

          <section className="card stack">
            <div className="row">
              <strong className="total-big">{c.claimNo}</strong>
              <span className={`badge ${c.status === "rejected" || c.status === "cancelled" ? "danger" : c.status === "deposited" ? "ok" : "warn"}`}>
                {STATUS_TEXT[c.status] ?? c.status}
              </span>
              {c.round > 1 && <span className="badge">{c.round}회차</span>}
            </div>
            <div>{c.committeeName} · {c.departmentName}</div>
            <div>청구 합계 <strong>{formatCents(c.totalCents)}</strong></div>
            <Progress status={c.status} />
          </section>

          {c.rejection && c.status === "rejected" && (
            <section className="card stack rejection-box">
              <strong>반려 사유</strong>
              <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{c.rejection.reason}</p>
              {c.actions.lastChance && <p className="warn" style={{ margin: 0 }}>다음 제출이 마지막 기회입니다.</p>}
              {!c.actions.canRevise && <p className="muted" style={{ margin: 0 }}>10번째 제출까지 반려되어 더 수정할 수 없습니다. 청구 취소만 할 수 있습니다.</p>}
              <div className="row">
                {c.actions.editToken && <Link className="btn primary" to={tokenHref(PATHS.claimEdit, c.actions.editToken)}>수정해서 다시 제출</Link>}
                {c.actions.cancelToken && <Link className="btn danger" to={tokenHref(PATHS.claimCancel, c.actions.cancelToken)}>청구 취소</Link>}
              </div>
            </section>
          )}

          {c.payment && (
            <section className="card">
              <strong>수표</strong> 번호 {c.payment.checkNumber} · 발행일 {c.payment.issuedDate} ·{" "}
              {c.payment.status === "void" ? "무효 처리됨" : c.payment.status === "deposited" ? "디파짓 완료" : c.payment.delivery === "mail" ? "우편 발송" : "교회에서 수령"}
            </section>
          )}

          <section className="card stack">
            <h2 style={{ margin: 0 }}>진행 기록</h2>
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
          </section>

          <section className="card stack">
            <h2 style={{ margin: 0 }}>영수증</h2>
            {fileErr && <p className="error">{fileErr}</p>}
            {c.entries.map((e, i) => (
              <div key={e.receiptId} className="review-receipt">
                <div className="row">
                  <strong>영수증 {i + 1}</strong>
                  <span className="muted">{e.receiptDate}</span>
                  <span>{e.noMerchant ? "[상호 없음]" : e.merchant}</span>
                  <span className="spacer" />
                  <span>청구 {formatCents(e.claimedCents)}</span>
                </div>
                <ul className="review-allocs">
                  {e.allocations.map((a, j) => (
                    <li key={j}>{a.itemCode} {a.itemName} — {a.description} {formatCents(a.amountCents)}</li>
                  ))}
                </ul>
                {e.partialReason && <div className="muted">일부만 청구 (영수증 {formatCents(e.receiptAmountCents)}): {e.partialReason}</div>}
                <div className="row">
                  {e.files.map((f, k) => (
                    <button key={f.fileId} className="btn ghost" onClick={() => openFile(f.fileId)}>
                      {f.contentType === "application/pdf" ? `PDF ${k + 1}` : `사진 ${k + 1}`} 보기
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </section>

          <section className="card">
            <div className="muted">청구인</div>
            <div>{c.claimant.nameKo} ({c.claimant.nameEn}) · {c.claimant.email}</div>
            <div className="muted" style={{ marginTop: "0.5rem" }}>수표 수취인 / 보낼 곳</div>
            <div>
              {c.effectivePayee.nameEn} ·{" "}
              {c.effectivePayee.delivery === "pickup"
                ? "교회에서 받기"
                : c.effectiveAddress
                  ? `${c.effectiveAddress.line1}${c.effectiveAddress.line2 ? ", " + c.effectiveAddress.line2 : ""}, ${c.effectiveAddress.city}, ${c.effectiveAddress.state} ${c.effectiveAddress.zip}`
                  : "우편"}
            </div>
          </section>
        </div>
      )}

      <RequestLinks />
      {anyDeviceSecrets().length > 0 && !forgot && (
        <button className="btn ghost" onClick={forgetDevice}>이 기기 잊기 (기억된 이메일 확인 지우기)</button>
      )}
      {forgot && <p className="ok">이 기기에 기억된 이메일 확인을 지웠습니다.</p>}
    </main>
  );
}
