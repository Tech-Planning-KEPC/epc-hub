// /admin/mail/confirm#t=... — shows the pending change; only the [적용] button changes anything (design 7.2 확인).
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { call, ApiError } from "../../lib/api";
import { errorText } from "../../lib/errors";
import { StaffLayout } from "../../components/StaffLayout";
import { useReauth } from "./Reauth";
import { SenderSummary } from "./SenderSummary";
import type { MailSettingsView } from "./types";
import { PageTitle } from "../../ui";

const KEY = "mailSenderConfirmToken";

/** Move the token from the URL fragment to sessionStorage (survives the login redirect) and clean the address bar. */
function takeToken(): string | null {
  const m = /[#&]t=([^&]+)/.exec(window.location.hash);
  if (m) {
    sessionStorage.setItem(KEY, decodeURIComponent(m[1]));
    window.history.replaceState(null, "", window.location.pathname);
  }
  return sessionStorage.getItem(KEY);
}

function Inner({ token }: { token: string | null }) {
  const [view, setView] = useState<MailSettingsView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const reauth = useReauth();

  useEffect(() => {
    if (!token) return;
    call<MailSettingsView>("adminGetMailSettings", { token }).then(setView, (e) => setErr(e instanceof Error ? e.message : String(e)));
  }, [token]);

  async function apply() {
    setBusy(true);
    setErr(null);
    try {
      const r = await reauth.run(() => call<{ applied: boolean; version: number }>("confirmMailSenderChange", { token }));
      sessionStorage.removeItem(KEY);
      setDone(r.version);
    } catch (e) {
      setErr(e instanceof ApiError || e instanceof Error ? e.message : "오류가 발생했습니다.");
    } finally {
      setBusy(false);
    }
  }

  if (!token) return <main className="page narrow"><p className="error">확인 링크가 없습니다. 메일의 링크를 다시 열어 주세요.</p></main>;
  if (done != null)
    return (
      <main className="page narrow stack">
        <PageTitle>적용했습니다</PageTitle>
        <p className="ok">새 발송 설정(버전 {done})으로 메일을 보냅니다.</p>
        <Link className="btn" to={PATHS.adminMail}>메일 발송 설정으로</Link>
      </main>
    );
  return (
    <main className="page narrow stack">
      <PageTitle>발송 설정 변경 확인</PageTitle>
      {reauth.dialog}
      {err && <p className="error">{err}</p>}
      {!view ? (
        !err && <p>불러오는 중…</p>
      ) : view.tokenCheck !== "ok" ? (
        <>
          <p className="error">{errorText(view.tokenCheck ?? "link_invalid")}</p>
          <Link className="btn" to={PATHS.adminMail}>메일 발송 설정으로</Link>
        </>
      ) : (
        <>
          <p>시험 메일을 받으셨다면 아래 설정을 적용해 주세요. 이 화면을 연 것만으로는 아무것도 바뀌지 않습니다.</p>
          <section className="card stack">
            <h2>지금 설정</h2>
            <SenderSummary cfg={view.active} />
          </section>
          <section className="card stack">
            <h2>{view.pending?.kind === "revert" ? "되돌릴 설정" : "새 설정"}</h2>
            <SenderSummary cfg={view.pending?.config ?? null} />
          </section>
          <div className="action-bar">
            <button className="btn primary big" onClick={apply} disabled={busy}>적용</button>
            <Link className="btn ghost" to={PATHS.adminMail}>적용하지 않기</Link>
          </div>
        </>
      )}
    </main>
  );
}

export default function MailConfirmPage() {
  const [token] = useState(takeToken);
  return (
    <StaffLayout allow={["admin"]}>
      <Inner token={token} />
    </StaffLayout>
  );
}
