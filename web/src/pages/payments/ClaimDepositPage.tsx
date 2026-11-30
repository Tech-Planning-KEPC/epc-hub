// Claimant deposit page (/claim/deposit#t=<deposit token>), design 8.1 and 10.3:
// opening the link changes nothing; [디파짓 완료] + confirm sends a POST through the callable.
// The token is read from the URL fragment and removed from the address bar right away.
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { formatCents } from "@shared/money";
import { call, ApiError } from "../../lib/api";
import type { DepositInfo } from "./types";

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

  useEffect(() => {
    if (!token) return;
    call<DepositInfo>("getDepositInfo", { token })
      .then(setInfo)
      .catch((e) => setError(e instanceof ApiError ? e.message : "정보를 불러오지 못했습니다. 잠시 뒤 다시 열어 주세요."));
  }, [token]);

  async function confirm() {
    if (!token || !info) return;
    if (!window.confirm(`수표 ${info.checkNumber} (${formatCents(info.totalCents)})를 은행에 입금하셨나요?\n[확인]을 누르면 디파짓 완료로 처리됩니다.`)) return;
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
    }
  }

  if (!token) {
    return (
      <main className="page narrow">
        <h1>디파짓 완료</h1>
        <div className="card stack">
          <p>링크 정보가 없습니다. 보안을 위해 주소의 링크 정보는 화면을 연 직후 지워집니다.</p>
          <p>메일의 [디파짓 완료] 링크를 다시 눌러 주세요.</p>
          <Link to="/">처음으로</Link>
        </div>
      </main>
    );
  }

  return (
    <main className="page narrow has-action-bar">
      <h1>수표 디파짓 완료</h1>
      {error && <p className="error card">{error}</p>}
      {!info && !error && <p>불러오는 중…</p>}
      {info && (
        <div className="stack">
          {info.status === "void" && (
            <div className="card">
              <strong className="error">이 수표는 무효 처리되었습니다.</strong>
              <p>이 링크로는 처리할 수 없습니다. 새 수표가 발송되면 새로 받는 메일의 링크를 사용해 주세요.</p>
            </div>
          )}
          {info.status === "deposited" && (
            <div className="card">
              <strong className="ok">{done ? "디파짓 완료로 처리했습니다. 감사합니다." : "이미 디파짓 완료로 처리된 수표입니다."}</strong>
              <p className="muted">더 이상 안내 메일이 가지 않습니다.</p>
            </div>
          )}
          {info.status === "sent" && (
            <div className="card">
              <p>
                수표를 은행에 입금하셨으면 아래 <strong>[디파짓 완료]</strong>를 눌러 주세요. 누르기 전까지 안내 메일이 계속 가고, 발송 30일이 지나면
                새 청구를 할 수 없습니다.
              </p>
            </div>
          )}
          <div className="card">
            <h2 style={{ marginTop: 0 }}>수표 정보</h2>
            <dl className="stack" style={{ margin: 0 }}>
              <div className="row"><dt className="muted">수표 번호</dt><dd style={{ margin: 0 }}>{info.checkNumber}</dd></div>
              <div className="row"><dt className="muted">금액</dt><dd style={{ margin: 0 }}><strong>{formatCents(info.totalCents)}</strong></dd></div>
              <div className="row"><dt className="muted">수취인</dt><dd style={{ margin: 0 }}>{info.payeeName}</dd></div>
              <div className="row"><dt className="muted">받는 방법</dt><dd style={{ margin: 0 }}>{info.delivery === "mail" ? "우편" : "교회에서 수령"}</dd></div>
              <div className="row"><dt className="muted">발행일</dt><dd style={{ margin: 0 }}>{info.issuedDate}</dd></div>
            </dl>
          </div>
          <div className="card">
            <h2 style={{ marginTop: 0 }}>이 수표에 포함된 청구</h2>
            <table className="table">
              <thead>
                <tr><th>청구 번호</th><th>부서</th><th className="num">금액</th></tr>
              </thead>
              <tbody>
                {info.claims.map((c) => (
                  <tr key={c.claimNo}>
                    <td>{c.claimNo}</td>
                    <td>{c.departmentName}</td>
                    <td className="num">{formatCents(c.totalCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {info.status === "sent" && (
            <div className="action-bar">
              <button className="btn primary big" disabled={busy} onClick={() => void confirm()}>
                {busy ? "처리 중…" : "디파짓 완료"}
              </button>
            </div>
          )}
        </div>
      )}
    </main>
  );
}
