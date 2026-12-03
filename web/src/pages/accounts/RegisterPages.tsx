// /register, /register/complete, /password/forgot, /password/complete (9.5, 9.7, 9.11).
import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { signInAnonymously, signOut } from "firebase/auth";
import { PATHS } from "@shared/urls";
import { LIMITS } from "@shared/constants";
import { auth } from "../../lib/firebase";
import { call } from "../../lib/api";
import { ErrorLine, NewPasswordFlow, type FlowResult } from "./components";
import { ACCOUNT_TYPE_TEXT, messageOf, REGISTER_TOKEN_KEY, scopeOf, takeHashToken } from "./flows";
import { StaffKakaoNotice } from "./KakaoNotice";
import { AppHeader, Button, Field, InlineField, LinkButton, Notice } from "../../ui";

interface RegisterInfo {
  token: string;
  accountId: string;
  label: string;
  accountType: string;
  /** The login mail verified with the initial-login code (server record). */
  loginEmail: string;
  expiresAt: number;
}

interface EmailRow {
  email: string;
  sent: boolean;
  code: string;
  verified: boolean;
  busy: boolean;
  err: string | null;
}

const emptyRow = (): EmailRow => ({ email: "", sent: false, code: "", verified: false, busy: false, err: null });

export function RegisterPage() {
  const [info] = useState<RegisterInfo | null>(() => {
    try {
      const r = JSON.parse(sessionStorage.getItem(REGISTER_TOKEN_KEY) ?? "null") as RegisterInfo | null;
      return r && r.expiresAt > Date.now() && r.loginEmail ? r : null;
    } catch {
      return null;
    }
  });
  const [ready, setReady] = useState(false);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [rows, setRows] = useState<EmailRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  // The registration screen uses its own anonymous session (App Check, rate limits), never a staff session (9.2).
  useEffect(() => {
    if (!info) return;
    const u = auth.currentUser;
    (u?.isAnonymous ? Promise.resolve() : signInAnonymously(auth).then(() => undefined))
      .then(() => setReady(true))
      .catch(() => setErr("잠시 뒤 다시 시도해 주세요. (접속이 많습니다)"));
  }, [info]);

  if (!info) {
    return (
      <main className="page narrow auth-page">
        <AppHeader variant="login" />
        <h1 className="auth-title">담당자 등록 신청</h1>
        <StaffKakaoNotice url={window.location.origin + PATHS.initialLogin} />
        <div className="card stack">
          <p style={{ margin: 0 }}>등록 신청 시간이 지났거나 처음 로그인을 하지 않았습니다.</p>
          <LinkButton variant="primary" block to={PATHS.initialLogin}>처음 로그인으로</LinkButton>
        </div>
      </main>
    );
  }

  const patch = (i: number, p: Partial<EmailRow>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...p } : r)));

  async function sendCode(i: number) {
    patch(i, { busy: true, err: null });
    try {
      await call("sendRegistrationEmailCode", { token: info!.token, email: rows[i].email });
      patch(i, { sent: true, busy: false });
    } catch (e) {
      patch(i, { busy: false, err: messageOf(e) });
    }
  }
  async function verify(i: number) {
    patch(i, { busy: true, err: null });
    try {
      await call("verifyRegistrationEmail", { token: info!.token, email: rows[i].email, code: rows[i].code });
      patch(i, { verified: true, busy: false });
    } catch (e) {
      patch(i, { busy: false, err: messageOf(e) });
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      // The login mail is added by the server from its own record; only extra personal addresses are sent.
      await call("submitRegistration", { token: info!.token, name, phone, emails: rows.filter((r) => r.verified).map((r) => r.email) });
      sessionStorage.removeItem(REGISTER_TOKEN_KEY);
      await signOut(auth).catch(() => undefined);
      setDone(true);
    } catch (ex) {
      setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <main className="page narrow auth-page">
        <AppHeader variant="login" />
        <h1 className="auth-title">등록 신청을 받았습니다</h1>
        <div className="card stack">
          <p>
            승인자({info.accountType === "dept" ? "그 위원회 위원장" : "관리자"})가 본인인지 확인한 뒤 승인하면, 확인한 이메일로 <b>등록 완료 링크</b>가 갑니다. 링크는 72시간 동안 쓸 수 있습니다.
          </p>
          <p className="muted">승인자가 교회에 등록된 연락처나 대면으로 연락드릴 수 있습니다. 승인 전에는 이 계정으로 아무것도 볼 수 없습니다.</p>
        </div>
      </main>
    );
  }

  // The login mail counts toward the 5 addresses (9.5).
  const maxPersonal = LIMITS.maxNotifyEmails - 1;
  return (
    <main className="page narrow auth-page">
      <AppHeader variant="login" />
      <h1 className="auth-title">담당자 등록 신청</h1>
      <StaffKakaoNotice url={window.location.origin + PATHS.initialLogin} />
      <form className="card" onSubmit={submit}>
        <Notice tone="info" className="acct-error">
          <b>{info.label}</b> ({ACCOUNT_TYPE_TEXT[info.accountType] ?? info.accountType} 계정, 로그인 아이디 <code>{info.loginEmail}</code>). 사람이 아니라 직책 계정이라, 등록하면 이 직책으로 오는 알림(전임자 때 처리된 청구의 참조 메일 포함)을 받습니다.
        </Notice>
        <Field label="이름">
          <input id="rg-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} autoComplete="name" />
        </Field>
        <Field label="전화번호">
          <input id="rg-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={30} autoComplete="tel" />
        </Field>
        <hr className="ui-divider" />
        <h2 className="acct-card-title">알림 받을 이메일 (최대 {LIMITS.maxNotifyEmails}개)</h2>
        <p className="muted">결재 요청 같은 알림이 이 주소로 갑니다. 방금 코드로 확인한 로그인 메일이 이미 들어 있습니다. 개인 이메일을 더 넣으려면 주소마다 6자리 확인 코드로 확인해 주세요.</p>
        <div className="field">
          <InlineField action={<span className="badge ok">로그인 메일 · 확인됨</span>}>
            <input value={info.loginEmail} disabled aria-label="로그인 메일" />
          </InlineField>
        </div>
        {rows.map((r, i) => (
          <div key={i} className="field">
            <InlineField
              action={
                r.verified ? (
                  <span className="badge ok">확인됨</span>
                ) : !r.sent ? (
                  <button type="button" className="btn" disabled={r.busy || !r.email} onClick={() => void sendCode(i)}>코드 받기</button>
                ) : null
              }
            >
              <input type="email" inputMode="email" autoCapitalize="none" value={r.email} disabled={r.verified || r.sent} onChange={(e) => patch(i, { email: e.target.value })} placeholder="name@example.com" />
            </InlineField>
            {r.sent && !r.verified && (
              <InlineField
                narrow
                action={
                  <>
                    <button type="button" className="btn primary" disabled={r.busy || r.code.trim().length !== 6} onClick={() => void verify(i)}>확인</button>
                    <button type="button" className="btn ghost" disabled={r.busy} onClick={() => void sendCode(i)}>다시 받기</button>
                    <button type="button" className="btn ghost" onClick={() => patch(i, { sent: false, code: "" })}>주소 고치기</button>
                  </>
                }
              >
                <input className="code-input" inputMode="numeric" maxLength={6} value={r.code} onChange={(e) => patch(i, { code: e.target.value })} placeholder="6자리 코드" />
              </InlineField>
            )}
            {r.err && <span className="err">{r.err}</span>}
          </div>
        ))}
        {rows.length < maxPersonal && (
          <button type="button" className="btn ghost" onClick={() => setRows((rs) => [...rs, emptyRow()])}>
            + 개인 이메일 추가 (선택)
          </button>
        )}
        <ErrorLine msg={err} />
        <Button type="submit" variant="primary" block className="acct-submit" disabled={!ready || !name.trim() || phone.trim().length < 7} busy={busy}>
          등록 신청
        </Button>
      </form>
    </main>
  );
}

/** Keep the one-time token across a reload of the same tab only (it is removed from the address bar at once). */
function useLinkToken(key: string): string | null {
  const [token] = useState<string | null>(() => {
    const t = takeHashToken();
    if (t) sessionStorage.setItem(key, t);
    return t ?? sessionStorage.getItem(key);
  });
  return token;
}

function CompletedView({ openAssignments, onLogin }: { openAssignments: number; onLogin: () => void }) {
  return (
    <div className="card stack">
      <p className="ok" style={{ fontWeight: 600 }}>
        완료되었습니다. 새 비밀번호로 다시 로그인해 주세요.
      </p>
      {openAssignments > 0 && <p>이 계정에 처리할 청구 {openAssignments}건이 있습니다.</p>}
      <p className="muted">비밀번호는 앱의 [내 정보 → 비밀번호 변경]으로만 바꿔 주세요.</p>
      <Button variant="primary" block onClick={onLogin}>로그인 화면으로</Button>
    </div>
  );
}

function LinkCompletePage({ title, storageKey, fn, intro }: { title: string; storageKey: string; fn: "completeRegistration" | "completePasswordReset"; intro: string }) {
  const nav = useNavigate();
  const token = useLinkToken(storageKey);
  const [done, setDone] = useState<{ openAssignments: number } | null>(null);
  if (!token) {
    return (
      <main className="page narrow auth-page">
        <AppHeader variant="login" />
        <h1 className="auth-title">{title}</h1>
        <Notice tone="error">링크가 올바르지 않습니다. 메일의 버튼을 다시 눌러 주세요.</Notice>
      </main>
    );
  }
  async function start(requestId: string, newPassword: string) {
    return call<FlowResult>(fn, { requestId, token, newPassword });
  }
  return (
    <main className="page narrow auth-page">
      <AppHeader variant="login" />
      <h1 className="auth-title">{title}</h1>
      {!done && <StaffKakaoNotice url={`${window.location.origin}${window.location.pathname}#t=${encodeURIComponent(token)}`} />}
      {done ? (
        <CompletedView
          openAssignments={done.openAssignments}
          onLogin={() => {
            sessionStorage.removeItem(storageKey);
            void signOut(auth).finally(() => nav(PATHS.login, { replace: true }));
          }}
        />
      ) : (
        <>
          <p className="muted auth-intro">{intro}</p>
          <NewPasswordFlow
            start={start}
            submitLabel="비밀번호 정하기"
            persistKey={storageKey}
            scope={scopeOf(token)}
            onDone={(r) => {
              sessionStorage.removeItem(storageKey);
              setDone({ openAssignments: r.openAssignments });
            }}
          />
        </>
      )}
    </main>
  );
}

export function RegisterCompletePage() {
  return (
    <LinkCompletePage
      title="등록 마치기"
      storageKey="epc.link.register"
      fn="completeRegistration"
      intro="이 계정에서 쓸 새 비밀번호를 정하면 등록이 끝납니다. 관리자 계정은 이어서 인증 앱(2단계 인증)을 등록합니다."
    />
  );
}

export function PasswordCompletePage() {
  return <LinkCompletePage title="새 비밀번호 정하기" storageKey="epc.link.reset" fn="completePasswordReset" intro="새 비밀번호를 정해 주세요. 다른 기기의 로그인은 모두 끝납니다." />;
}

export function PasswordForgotPage() {
  const [id, setId] = useState("");
  const [sent, setSent] = useState(false);
  const [rid, setRid] = useState("");
  const [code, setCode] = useState("");
  const [codeOk, setCodeOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [err2, setErr2] = useState<string | null>(null);

  async function request(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await call("requestPasswordReset", { loginId: id.trim().toLowerCase() });
      setSent(true);
    } catch (ex) {
      setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }
  async function verify(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr2(null);
    try {
      await call("verifyRecoveryCode", { loginId: rid.trim().toLowerCase(), code });
      setCodeOk(true);
    } catch (ex) {
      setErr2(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page narrow auth-page">
      <AppHeader variant="login" />
      <h1 className="auth-title">비밀번호를 잊었어요</h1>
      <StaffKakaoNotice />
      {sent ? (
        <div className="card">
          <p>요청을 접수했습니다. 승인자가 확인 후 연락드립니다.</p>
          <p className="muted">승인되면 그 계정의 알림 이메일 중 하나로 재설정 링크(1시간 유효)가 갑니다.</p>
        </div>
      ) : (
        <form className="card" onSubmit={request}>
          <Field label="로그인 아이디(이메일)" hint="이메일 주소 전체. 승인자(부장 계정은 위원장, 그 외는 관리자)가 본인 확인 후 재설정 링크를 보냅니다.">
            <input id="pf-id" inputMode="email" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={id} onChange={(e) => setId(e.target.value)} />
          </Field>
          <ErrorLine msg={err} />
          <Button type="submit" variant="primary" block disabled={!id.trim()} busy={busy}>재설정 요청</Button>
        </form>
      )}
      <h2 className="auth-sub">관리자에게서 복구 코드를 받으셨나요?</h2>
      {codeOk ? (
        <div className="card">
          <p className="ok">확인되었습니다. 그 주소로 재설정 링크를 보냈습니다. 메일을 확인해 주세요.</p>
        </div>
      ) : (
        <form className="card" onSubmit={verify}>
          <Field label="로그인 아이디(이메일)" hint="이메일 주소 전체">
            <input id="rc-id" inputMode="email" autoCapitalize="none" value={rid} onChange={(e) => setRid(e.target.value)} />
          </Field>
          <Field label="6자리 코드" hint="알림 이메일이 없어 관리자가 복구용 주소를 입력한 경우에만 씁니다. 그 주소로 온 코드를 넣으세요.">
            <input id="rc-code" className="code-input" inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
          </Field>
          <ErrorLine msg={err2} />
          <Button type="submit" block disabled={busy || !rid.trim() || code.trim().length !== 6}>코드 확인</Button>
        </form>
      )}
      <nav className="auth-links" aria-label="로그인 도움">
        <Link to={PATHS.login}>로그인으로</Link>
        <Link to={PATHS.initialLogin}>처음 로그인</Link>
      </nav>
    </main>
  );
}
