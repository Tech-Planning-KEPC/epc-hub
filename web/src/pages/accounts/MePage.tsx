// /me: 내 정보 (9.6), 알림 이메일 (9.8, 최대 5개, 코드 확인), 비밀번호 변경 (9.11, 새 로그인 계정).
import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { signOut } from "firebase/auth";
import { LIMITS } from "@shared/constants";
import { PATHS } from "@shared/urls";
import { auth } from "../../lib/firebase";
import { call } from "../../lib/api";
import { useSession } from "../../lib/session";
import { StaffLayout } from "../../components/StaffLayout";
import { ErrorLine, NewPasswordFlow, isCancelled, useReauth, type FlowResult } from "./components";
import { ACCOUNT_TYPE_TEXT, messageOf } from "./flows";

interface MyEmail {
  emailId: string;
  email: string;
  status: "pending" | "verified";
  addedAt: number | null;
  verifiedAt: number | null;
}

function Profile() {
  const { account, refresh } = useSession();
  const [name, setName] = useState(account?.holderName ?? "");
  const [phone, setPhone] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    void call<{ holderPhone: string | null; holderName: string | null }>("getMyAccount").then((a) => {
      setPhone(a.holderPhone ?? "");
      setName(a.holderName ?? "");
    });
  }, []);
  async function save(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setMsg(null);
    try {
      await call("updateMyProfile", { holderName: name, holderPhone: phone });
      await refresh();
      setMsg("저장했습니다.");
    } catch (ex) {
      setErr(messageOf(ex));
    }
  }
  if (!account) return null;
  return (
    <form className="card" onSubmit={save}>
      <h2 style={{ marginTop: 0 }}>내 정보</h2>
      <p className="muted">
        {account.label} · {ACCOUNT_TYPE_TEXT[account.accountType]} 계정 · 아이디 <code>{account.accountId}</code>
      </p>
      <div className="field">
        <label htmlFor="me-name">담당자 이름</label>
        <input id="me-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} />
      </div>
      <div className="field">
        <label htmlFor="me-phone">전화번호</label>
        <input id="me-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={30} />
      </div>
      {msg && <p className="ok">{msg}</p>}
      <ErrorLine msg={err} />
      <button className="btn primary" disabled={!name.trim()}>저장</button>
    </form>
  );
}

function NotifyEmails() {
  const { run, dialog } = useReauth();
  const [emails, setEmails] = useState<MyEmail[]>([]);
  const [newEmail, setNewEmail] = useState("");
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const load = async () => setEmails((await call<{ emails: MyEmail[] }>("listMyNotifyEmails")).emails);
  useEffect(() => {
    void load().catch((e) => setErr(messageOf(e)));
  }, []);

  async function act(fn: () => Promise<unknown>, ok?: string) {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      await run(fn);
      await load();
      if (ok) setMsg(ok);
    } catch (e) {
      if (!isCancelled(e)) setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const verified = emails.filter((e) => e.status === "verified");
  return (
    <div className="card">
      {dialog}
      <h2 style={{ marginTop: 0 }}>알림 이메일</h2>
      <p className="muted">결재 요청 같은 알림이 확인된 주소 전부로 갑니다. 최대 {LIMITS.maxNotifyEmails}개. 추가·삭제할 때는 비밀번호를 다시 입력합니다.</p>
      {emails.length === 0 && <p className="warn">등록된 알림 이메일이 없습니다. 이 계정으로 오는 알림을 아무도 받지 못합니다.</p>}
      {emails.map((e) => (
        <div className="email-row" key={e.emailId}>
          <span className="addr">{e.email}</span>
          {e.status === "verified" ? <span className="badge ok">확인됨</span> : <span className="badge warn">확인 전</span>}
          {e.status === "pending" && (
            <>
              <input className="code-input" inputMode="numeric" maxLength={6} placeholder="코드" style={{ width: 130 }} value={codes[e.emailId] ?? ""} onChange={(x) => setCodes({ ...codes, [e.emailId]: x.target.value })} />
              <button className="btn primary" disabled={busy || (codes[e.emailId] ?? "").trim().length !== 6} onClick={() => void act(() => call("verifyNotifyEmail", { emailId: e.emailId, code: codes[e.emailId] }), "확인되었습니다.")}>
                확인
              </button>
              <button className="btn ghost" disabled={busy} onClick={() => void act(() => call("addNotifyEmail", { email: e.email }), "코드를 다시 보냈습니다.")}>
                코드 다시 받기
              </button>
            </>
          )}
          <button
            className="btn ghost"
            disabled={busy}
            onClick={() => {
              const last = e.status === "verified" && verified.length === 1;
              const q = last ? "마지막 확인된 주소입니다. 지우면 이 계정으로 오는 알림을 아무도 받지 못하게 됩니다. 지울까요?" : `${e.email} 주소를 지울까요?`;
              if (window.confirm(q)) void act(() => call("removeNotifyEmail", { emailId: e.emailId }), "지웠습니다.");
            }}
          >
            삭제
          </button>
        </div>
      ))}
      {emails.length < LIMITS.maxNotifyEmails && (
        <form
          className="row"
          style={{ marginTop: "0.75rem" }}
          onSubmit={(ev) => {
            ev.preventDefault();
            void act(async () => {
              await call("addNotifyEmail", { email: newEmail });
              setNewEmail("");
            }, "확인 코드를 보냈습니다. 메일의 6자리 코드를 넣어 주세요.");
          }}
        >
          <input type="email" inputMode="email" autoCapitalize="none" placeholder="새 알림 이메일" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} style={{ flex: 1, minWidth: 200, padding: "0.55rem", fontSize: 16, border: "1px solid var(--line)", borderRadius: 8 }} />
          <button className="btn" disabled={busy || !newEmail.trim()}>추가</button>
        </form>
      )}
      {msg && <p className="ok">{msg}</p>}
      <ErrorLine msg={err} />
      {verified.length > 0 && (
        <button className="btn ghost" disabled={busy} onClick={() => void act(() => call("sendTestNotification"), "시험 메일을 보냈습니다. 몇 분 안에 도착합니다.")}>
          시험 메일 보내기
        </button>
      )}
    </div>
  );
}

function ChangePassword() {
  const nav = useNavigate();
  const { run, dialog } = useReauth();
  const [open, setOpen] = useState(false);
  async function start(requestId: string, newPassword: string) {
    return run(() => call<FlowResult>("changePassword", { requestId, newPassword }));
  }
  return (
    <div className="card">
      {dialog}
      <h2 style={{ marginTop: 0 }}>비밀번호 변경</h2>
      <p className="muted">바꾸면 다른 기기의 로그인도 모두 끝나고, 새 비밀번호로 다시 로그인합니다.</p>
      {!open ? (
        <button className="btn" onClick={() => setOpen(true)}>비밀번호 바꾸기</button>
      ) : (
        <NewPasswordFlow
          start={start}
          submitLabel="비밀번호 바꾸기"
          persistKey="change"
          scope={auth.currentUser?.uid ?? "none"}
          onDone={() => void signOut(auth).finally(() => nav(PATHS.login, { replace: true, state: { notice: "비밀번호를 바꿨습니다. 새 비밀번호로 로그인해 주세요." } }))}
        />
      )}
    </div>
  );
}

export function MePage() {
  const { account } = useSession();
  return (
    <StaffLayout>
      <main className="page narrow stack">
        <h1>내 정보</h1>
        <Profile key={account?.accountId} />
        <NotifyEmails />
        <ChangePassword />
      </main>
    </StaffLayout>
  );
}
