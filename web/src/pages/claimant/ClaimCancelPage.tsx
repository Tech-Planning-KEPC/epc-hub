// /claim/cancel#t=<cancel token> — 반려된 청구 취소 (design.md 6.6 취소와 방치). Email re-check, optional reason,
// and an explicit confirmation; opening the link alone changes nothing.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { formatCents } from "@shared/money";
import { call, ApiError } from "../../lib/api";
import { useHashToken } from "./lib/hashToken";
import { ensureAnonymous, StaffSessionError } from "./lib/anon";
import { EmailVerify } from "./components/EmailVerify";
import { KakaoNotice } from "./components/KakaoNotice";
import { StaffNotice } from "./components/StaffNotice";
import { RequestLinks } from "./components/RequestLinks";

interface Start {
  draftId: string;
  maskedEmail: string;
  claimNo: string;
  round: number;
  totalCents: number;
  departmentName: string;
}

const REASONS = ["다시 새로 청구하겠습니다", "청구하지 않기로 했습니다", "잘못 제출했습니다"];

export default function ClaimCancelPage() {
  const token = useHashToken();
  const [start, setStart] = useState<Start | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const [choice, setChoice] = useState("");
  const [other, setOther] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (!token) return setErr("취소 링크가 없습니다. 반려 메일의 [청구 취소] 링크로 들어와 주세요.");
    (async () => {
      try {
        await ensureAnonymous();
        setStart(await call<Start>("startClaimCancel", { token }));
      } catch (e) {
        setErr(e instanceof StaffSessionError ? "staff" : e instanceof ApiError ? e.message : "지금은 열 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
      }
    })();
  }, [token]);

  async function cancel() {
    if (!start || !token) return;
    if (!window.confirm(`청구 ${start.claimNo}를 취소할까요? 취소하면 이 청구는 더 진행되지 않습니다.`)) return;
    setBusy(true);
    setErr(null);
    try {
      const reason = choice === "other" ? other : choice;
      await call("cancelClaim", { token, draftId: start.draftId, reason: reason || null });
      setDone(true);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "취소하지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page narrow claimant-page">
      <h1>청구 취소</h1>
      <KakaoNotice />
      {err === "staff" && <StaffNotice />}
      {err && err !== "staff" && (
        <>
          <div className="card error">{err}</div>
          {!start && <RequestLinks title="새 링크 받기" />}
        </>
      )}
      {start && !done && (
        <div className="card">
          청구 번호 <strong>{start.claimNo}</strong> · {start.departmentName} · {formatCents(start.totalCents)}
        </div>
      )}
      {start && !verified && !done && <EmailVerify draftId={start.draftId} maskedEmail={start.maskedEmail} publicDevice={false} onVerified={() => setVerified(true)} />}
      {start && verified && !done && (
        <section className="card stack">
          <p style={{ margin: 0 }}>취소 이유 (선택)</p>
          {REASONS.map((r) => (
            <label key={r} className="row" style={{ fontWeight: 400 }}>
              <input type="radio" name="reason" checked={choice === r} onChange={() => setChoice(r)} /> {r}
            </label>
          ))}
          <label className="row" style={{ fontWeight: 400 }}>
            <input type="radio" name="reason" checked={choice === "other"} onChange={() => setChoice("other")} /> 기타
          </label>
          {choice === "other" && (
            <div className="field">
              <input maxLength={200} value={other} onChange={(e) => setOther(e.target.value)} placeholder="이유를 적어 주세요" />
            </div>
          )}
          <p className="muted" style={{ margin: 0 }}>취소해도 청구서와 영수증 기록은 보관됩니다. 실수로 취소했다면 30일 안에 재정부·관리자에게 문의해 주세요.</p>
          <div className="action-bar">
            <Link className="btn" to={PATHS.home}>취소하지 않기</Link>
            <button className="btn danger" onClick={cancel} disabled={busy}>{busy ? "처리 중…" : "청구 취소하기"}</button>
          </div>
        </section>
      )}
      {done && (
        <div className="card stack done-card">
          <h2 style={{ margin: 0 }}>청구를 취소했습니다</h2>
          <p style={{ margin: 0 }}>확인 메일이 확인된 이메일로 갑니다.</p>
          <Link className="btn" to={PATHS.claimNew}>새 청구서 쓰기</Link>
        </div>
      )}
    </main>
  );
}
