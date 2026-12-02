// Claimant deposit page (/claim/deposit#t=<deposit token>), design 8.1 and 10.3:
// opening the link changes nothing; [디파짓 완료] + a confirmation Sheet sends a POST through the callable.
// Layout 8.3.4 ⑧: one check-info card + the fixed [디파짓 완료] bar.
// The token is read from the URL fragment and removed from the address bar right away.
import { useEffect, useMemo, useState } from "react";
import { useLocation } from "react-router-dom";
import { formatCents } from "@shared/money";
import { call, ApiError } from "../../lib/api";
import { AppHeader, BottomBar, Button, LinkButton, Notice, PageTitle, Section, Sheet, Skeleton } from "../../ui";
import type { DepositInfo } from "./types";
import "../claimant/view.css";

function parseToken(hash: string): string | null {
  const m = /(?:^#|&)t=([^&]+)/.exec(hash);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

// Token per navigation (keyed by the router location key), not per page load: a second deposit link opened in
// the same tab without a reload is a new navigation with its own #t. The map keeps the value across React
// StrictMode double renders after the fragment has already been removed from the address bar.
const tokenByNav = new Map<string, string | null>();

function tokenFor(navKey: string, hash: string): string | null {
  const fresh = parseToken(hash);
  if (fresh !== null) {
    tokenByNav.set(navKey, fresh);
    // Remove the token from the address bar; keep history.state so the router's location key stays the same.
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    return fresh;
  }
  return tokenByNav.get(navKey) ?? null;
}

export default function ClaimDepositPage() {
  const location = useLocation();
  const navKey = location.key;
  // Read the live fragment (the router's copy still holds the token after our replaceState); recompute on every
  // navigation or fragment change.
  const token = useMemo(() => tokenFor(navKey, window.location.hash), [navKey, location.hash]);
  return <DepositView key={`${navKey}:${token ?? ""}`} token={token} />;
}

function DepositView({ token }: { token: string | null }) {
  const [info, setInfo] = useState<DepositInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    if (!token) return;
    call<DepositInfo>("getDepositInfo", { token })
      .then(setInfo)
      .catch((e) => setError(e instanceof ApiError ? e.message : "정보를 불러오지 못했습니다. 잠시 뒤 다시 열어 주세요."));
  }, [token]);

  async function confirm() {
    if (!token || !info) return;
    setBusy(true);
    setError(null);
    try {
      await call("confirmDeposit", { token });
      setDone(true);
      setInfo({ ...info, status: "deposited" });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
      if (e instanceof ApiError && e.reason === "payment_void") setInfo({ ...info, status: "void" });
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  if (!token) {
    return (
      <>
        <AppHeader linkTo="/" />
        <main className="page narrow claimant-page view-page">
          <PageTitle>디파짓 완료</PageTitle>
          <Notice tone="warn">
            <p>링크 정보가 없습니다. 보안을 위해 주소의 링크 정보는 화면을 연 직후 지워집니다.</p>
            <p>메일의 [디파짓 완료] 링크를 다시 눌러 주세요.</p>
          </Notice>
          <div className="view-action-buttons">
            <LinkButton variant="secondary" to="/">처음으로</LinkButton>
          </div>
        </main>
      </>
    );
  }

  return (
    <>
      <AppHeader linkTo="/" />
      <main className="page narrow claimant-page view-page">
        <PageTitle>수표 디파짓 완료</PageTitle>
        {error && <Notice tone="error" live>{error}</Notice>}
        {!info && !error && <Skeleton rows={4} label="수표 정보를 불러오는 중" />}
        {info && (
          <div className="view-detail">
            {info.status === "void" && (
              <Notice tone="warn" title="이 수표는 무효 처리되었습니다.">
                이 링크로는 처리할 수 없습니다. 새 수표가 발송되면 새로 받는 메일의 링크를 사용해 주세요.
              </Notice>
            )}
            {info.status === "deposited" && (
              <Notice tone="success" live title={done ? "디파짓 완료로 처리했습니다. 감사합니다." : "이미 디파짓 완료로 처리된 수표입니다."}>
                더 이상 안내 메일이 가지 않습니다.
              </Notice>
            )}
            {info.status === "sent" && (
              <p className="muted view-line">
                은행에 입금하셨으면 [디파짓 완료]를 눌러 주세요. 누르기 전까지 안내 메일이 계속 가고, 발송 30일이 지나면 새 청구를 할 수 없습니다.
              </p>
            )}
            <Section title="수표 정보">
              <dl className="view-dl">
                <dt>수표 번호</dt>
                <dd>{info.checkNumber}</dd>
                <dt>금액</dt>
                <dd><strong>{formatCents(info.totalCents)}</strong></dd>
                <dt>받는 사람</dt>
                <dd>{info.payeeName}</dd>
                <dt>받는 방법</dt>
                <dd>{info.delivery === "mail" ? "우편" : "교회에서 수령"}</dd>
                <dt>발행일</dt>
                <dd>{info.issuedDate}</dd>
              </dl>
              <hr className="ui-divider" />
              <h3 className="view-subtitle">이 수표에 포함된 청구</h3>
              <ul className="view-claims">
                {info.claims.map((c) => (
                  <li key={c.claimNo}>
                    <span>{c.claimNo} <span className="muted">· {c.departmentName}</span></span>
                    <strong>{formatCents(c.totalCents)}</strong>
                  </li>
                ))}
              </ul>
            </Section>
            {info.status === "sent" && (
              <BottomBar summary={<>수표 {info.checkNumber} · <strong>{formatCents(info.totalCents)}</strong></>}>
                <Button variant="primary" busy={busy} onClick={() => setAsking(true)}>디파짓 완료</Button>
              </BottomBar>
            )}
          </div>
        )}
        <Sheet
          open={asking}
          title="은행에 입금하셨나요?"
          confirmLabel="확인"
          busy={busy}
          onConfirm={() => void confirm()}
          onCancel={() => setAsking(false)}
        >
          {info && <p>수표 {info.checkNumber} ({formatCents(info.totalCents)})를 디파짓 완료로 처리합니다.</p>}
        </Sheet>
      </main>
    </>
  );
}
