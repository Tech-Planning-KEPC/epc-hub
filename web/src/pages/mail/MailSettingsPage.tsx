// /admin/mail — current sender, pending change, change form, revert (design 7.2 관리자의 발송 설정 변경).
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { call, ApiError } from "../../lib/api";
import { StaffLayout } from "../../components/StaffLayout";
import { useReauth } from "./Reauth";
import { SenderSummary } from "./SenderSummary";
import { fmtTime, type MailSettingsView } from "./types";
import { PageTitle } from "../../ui";

const TEST_STATUS: Record<string, string> = {
  queued: "시험 메일 보내는 중",
  sent: "시험 메일을 보냈습니다. 메일함에서 확인 링크를 열어 주세요.",
  failed: "시험 메일을 보내지 못했습니다. 주소와 앱 비밀번호를 확인해 다시 요청해 주세요.",
};

const msg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : "오류가 발생했습니다.");

function Inner() {
  const [view, setView] = useState<MailSettingsView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"alias" | "mailbox">("alias");
  const [fromAddress, setFromAddress] = useState("");
  const [fromName, setFromName] = useState("임마누엘장로교회 지출청구");
  const [smtpUser, setSmtpUser] = useState("");
  const [appPassword, setAppPassword] = useState("");
  const reauth = useReauth();

  async function load() {
    try {
      setView(await call<MailSettingsView>("adminGetMailSettings", {}));
    } catch (e) {
      setErr(msg(e));
    }
  }
  useEffect(() => void load(), []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const body =
        mode === "alias"
          ? { mode, fromAddress, fromName }
          : { mode, fromAddress: fromAddress || smtpUser, fromName, smtpUser, appPassword };
      await reauth.run(() => call("adminUpdateMailSender", body));
      setAppPassword("");
      setNotice("변경을 요청했습니다. 새 설정으로 시험 메일을 보냈으니 메일의 확인 링크를 30분 안에 열어 [적용]을 눌러 주세요.");
      await load();
    } catch (x) {
      setErr(msg(x));
    } finally {
      setBusy(false);
    }
  }

  async function revert() {
    if (!confirm("이전 발송 설정으로 되돌릴까요? 이전 설정으로 시험 메일을 보낸 뒤 확인해야 적용됩니다.")) return;
    setBusy(true);
    setErr(null);
    try {
      await reauth.run(() => call("adminRevertMailSender", {}));
      setNotice("되돌리기를 요청했습니다. 이전 설정으로 보낸 시험 메일의 확인 링크를 열어 주세요.");
      await load();
    } catch (x) {
      setErr(msg(x));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page">
      <PageTitle>메일 발송 설정</PageTitle>
      {reauth.dialog}
      {err && <p className="error">{err}</p>}
      {notice && <p className="ok">{notice}</p>}
      {!view ? (
        <p>불러오는 중…</p>
      ) : (
        <div className="stack">
          {view.mode === "sandbox" && (
            <p className="badge warn">시험 환경입니다. 모든 메일이 시험용 받은편지함으로만 갑니다.</p>
          )}
          <section className="card stack">
            <h2>지금 쓰는 설정 (버전 {view.version})</h2>
            <SenderSummary cfg={view.active} />
            <p className="muted">
              오늘 보낸 메일 {view.todaySent.toLocaleString()}통 · 하루 한도는 약 2,000통입니다. <Link to={PATHS.adminMailJobs}>발송 실패 목록</Link>
            </p>
          </section>

          {view.pending && (
            <section className="card stack">
              <h2>확인을 기다리는 {view.pending.kind === "revert" ? "되돌리기" : "변경"}</h2>
              <SenderSummary cfg={view.pending.config} />
              <p className="muted">
                요청 {view.pending.requestedBy} · {fmtTime(view.pending.requestedAtMs)}
              </p>
              <p className={view.pending.testStatus === "failed" ? "error" : ""}>{TEST_STATUS[view.pending.testStatus]}</p>
              {!view.pending.mine && <p className="muted">다른 관리자가 요청한 변경입니다. 새로 요청하면 이 변경은 무효가 됩니다.</p>}
            </section>
          )}

          <form className="card stack" onSubmit={submit}>
            <h2>발송 설정 바꾸기</h2>
            <p className="muted">교회 메일(kepc.org) 사서함이나, 그 사서함에 Gmail "다른 주소로 보내기"로 등록한 별칭만 쓸 수 있습니다. 요청하면 새 설정으로 내 알림 이메일에 시험 메일이 가고, 그 메일의 링크에서 [적용]을 눌러야 바뀝니다.</p>
            <div className="row">
              <label>
                <input type="radio" checked={mode === "alias"} onChange={() => setMode("alias")} /> 보내는 주소·이름만 바꾸기 (같은 사서함)
              </label>
              <label>
                <input type="radio" checked={mode === "mailbox"} onChange={() => setMode("mailbox")} /> 다른 사서함으로 바꾸기
              </label>
            </div>
            {mode === "mailbox" && (
              <>
                <div className="field">
                  <label htmlFor="smtp">발송 사서함 주소</label>
                  <input id="smtp" type="email" value={smtpUser} onChange={(e) => setSmtpUser(e.target.value)} placeholder="name@kepc.org" required />
                </div>
                <div className="field">
                  <label htmlFor="apppw">앱 비밀번호 (16자리)</label>
                  <input id="apppw" type="password" autoComplete="off" value={appPassword} onChange={(e) => setAppPassword(e.target.value)} required />
                  <span className="hint">그 사서함의 Google 계정 → 보안 → 앱 비밀번호에서 만듭니다. 저장 후에는 다시 볼 수 없습니다.</span>
                </div>
              </>
            )}
            <div className="field">
              <label htmlFor="from">보내는 주소{mode === "mailbox" ? " (비우면 사서함 주소)" : ""}</label>
              <input id="from" type="email" value={fromAddress} onChange={(e) => setFromAddress(e.target.value)} placeholder="name@kepc.org" required={mode === "alias"} />
            </div>
            <div className="field">
              <label htmlFor="fromName">보내는 사람 이름</label>
              <input id="fromName" value={fromName} maxLength={60} onChange={(e) => setFromName(e.target.value)} required />
            </div>
            <div className="action-bar">
              <button className="btn primary" disabled={busy}>시험 메일 보내고 변경 요청</button>
              {view.previous && (
                <button type="button" className="btn" onClick={revert} disabled={busy}>이전 설정으로 되돌리기</button>
              )}
            </div>
          </form>
          {view.previous && (
            <section className="card stack">
              <h2>이전 설정</h2>
              <SenderSummary cfg={view.previous} />
            </section>
          )}
        </div>
      )}
    </main>
  );
}

export default function MailSettingsPage() {
  return (
    <StaffLayout allow={["admin"]}>
      <Inner />
    </StaffLayout>
  );
}
