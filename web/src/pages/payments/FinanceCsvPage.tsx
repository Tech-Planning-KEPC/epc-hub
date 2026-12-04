// /finance/csv: 월별 지출 CSV와 미처리 CSV (design 12.2). Requires re-auth within 5 minutes (10.4).
import { useState } from "react";
import {
  EmailAuthProvider,
  getMultiFactorResolver,
  reauthenticateWithCredential,
  TotpMultiFactorGenerator,
  type MultiFactorError,
  type MultiFactorResolver,
} from "firebase/auth";
import { pacificDate } from "@shared/time";
import { StaffLayout } from "../../components/StaffLayout";
import { staffAuth } from "../../lib/firebase";
import { call, ApiError } from "../../lib/api";
import { Notice, PageTitle } from "../../ui";

type Req = { kind: "monthly"; month: string } | { kind: "open" };

function download(fileName: string, content: string) {
  // content already starts with the UTF-8 BOM.
  const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function FinanceCsvPage() {
  const [month, setMonth] = useState(() => pacificDate(new Date()).slice(0, 7));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingReq, setPendingReq] = useState<Req | null>(null);

  async function run(req: Req) {
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      const r = await call<{ fileName: string; content: string; rows: number }>("exportCsv", req);
      download(r.fileName, r.content);
      setMsg(`${r.fileName} 파일을 내려받았습니다 (${r.rows}줄).`);
    } catch (e) {
      if (e instanceof ApiError && e.reason === "reauth_required") setPendingReq(req);
      else setError(e instanceof ApiError ? e.message : "내려받지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <StaffLayout allow={["finance", "admin"]}>
      <main className="page narrow">
        <PageTitle>CSV 내려받기</PageTitle>
        <p className="muted">개인정보가 들어 있는 파일입니다. 보안을 위해 내려받기 전에 비밀번호를 다시 확인하고, 내려받은 기록이 남습니다.</p>
        <div className="card stack">
          <h2 className="card-title">월별 지출 CSV</h2>
          <p className="muted" style={{ margin: 0 }}>
            수표 발송일(태평양 시간)이 그 달인 수표 기준입니다. 무효 수표는 빠집니다. 합계는 '줄 금액' 열만 더하세요.
          </p>
          <div className="field">
            <label htmlFor="month">월</label>
            <input id="month" type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
          </div>
          <button className="btn primary" disabled={busy || !/^\d{4}-\d{2}$/.test(month)} onClick={() => void run({ kind: "monthly", month })}>
            월별 CSV 내려받기
          </button>
        </div>
        <div className="card stack">
          <h2 className="card-title">미처리 CSV</h2>
          <p className="muted" style={{ margin: 0 }}>오늘 기준 끝나지 않은 청구(결재 중, 수표 발송 대기, 입금 대기, 청구자 수정 대기)와 현재 단계입니다.</p>
          <button className="btn" disabled={busy} onClick={() => void run({ kind: "open" })}>미처리 CSV 내려받기</button>
        </div>
        {msg && <p className="ok">{msg}</p>}
        {error && <Notice tone="error" live>{error}</Notice>}
        {pendingReq && (
          <Reauth
            onCancel={() => setPendingReq(null)}
            onDone={() => {
              const r = pendingReq;
              setPendingReq(null);
              void run(r);
            }}
          />
        )}
      </main>
    </StaffLayout>
  );
}

function Reauth({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [resolver, setResolver] = useState<MultiFactorResolver | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    const user = staffAuth().currentUser;
    if (!user?.email) return;
    setBusy(true);
    setError(null);
    try {
      if (resolver) {
        const hint = resolver.hints.find((h) => h.factorId === TotpMultiFactorGenerator.FACTOR_ID) ?? resolver.hints[0];
        await resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code.trim()));
      } else {
        await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
      }
      await user.getIdToken(true);
      onDone();
    } catch (e) {
      const err = e as { code?: string };
      if (err.code === "auth/multi-factor-auth-required") {
        setResolver(getMultiFactorResolver(staffAuth(), e as MultiFactorError));
      } else {
        setError(resolver ? "인증 코드가 맞지 않습니다." : "비밀번호가 맞지 않습니다.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card stack">
      <h2 className="card-title">비밀번호 다시 확인</h2>
      {!resolver ? (
        <div className="field">
          <label htmlFor="pw">비밀번호</label>
          <input id="pw" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
      ) : (
        <div className="field">
          <label htmlFor="totp">인증 앱의 6자리 코드</label>
          <input id="totp" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} />
        </div>
      )}
      {error && <Notice tone="error" live>{error}</Notice>}
      <div className="row">
        <button className="btn" onClick={onCancel} disabled={busy}>취소</button>
        <button className="btn primary" disabled={busy || (!resolver ? !password : code.trim().length !== 6)} onClick={() => void submit()}>
          확인
        </button>
      </div>
    </div>
  );
}
