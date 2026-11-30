// /login and /login/initial (9.1 로그인 방식, 9.2 초기 비밀번호, Q7 관리자 TOTP).
import { useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  browserLocalPersistence,
  browserSessionPersistence,
  getMultiFactorResolver,
  setPersistence,
  signInWithEmailAndPassword,
  signOut,
  TotpMultiFactorGenerator,
  type MultiFactorError,
  type MultiFactorResolver,
} from "firebase/auth";
import { FirebaseError } from "firebase/app";
import { PATHS } from "@shared/urls";
import { auth } from "../../lib/firebase";
import { call } from "../../lib/api";
import { useSession } from "../../lib/session";
import { ErrorLine } from "./components";
import { StaffKakaoNotice } from "./KakaoNotice";
import { messageOf, reasonOf, REGISTER_TOKEN_KEY } from "./flows";

const GENERIC = "아이디 또는 비밀번호가 맞지 않습니다.";

async function tryInitialLogin(accountId: string, password: string): Promise<boolean> {
  try {
    const r = await call<{ token: string; accountId: string; label: string; accountType: string; expiresAt: number }>("initialLogin", { accountId, password });
    sessionStorage.setItem(REGISTER_TOKEN_KEY, JSON.stringify(r));
    return true;
  } catch (e) {
    if (reasonOf(e) === "rate_limited") throw e;
    return false;
  }
}

export function LoginPage() {
  const nav = useNavigate();
  const loc = useLocation() as { state?: { from?: string; notice?: string } };
  const { refresh } = useSession();
  const [id, setId] = useState("");
  const [pw, setPw] = useState("");
  const [keep, setKeep] = useState(true);
  const [resolver, setResolver] = useState<MultiFactorResolver | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function finish() {
    try {
      await call("getMyAccount");
    } catch (e) {
      await signOut(auth);
      setErr(messageOf(e));
      return;
    }
    await refresh();
    nav(loc.state?.from ?? PATHS.approverQueue, { replace: true });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const accountId = id.trim().toLowerCase();
    try {
      await setPersistence(auth, keep ? browserLocalPersistence : browserSessionPersistence);
      if (resolver) {
        await resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(resolver.hints[0].uid, code.trim()));
        return await finish();
      }
      const { email } = await call<{ email: string }>("getLoginEmail", { accountId });
      try {
        await signInWithEmailAndPassword(auth, email, pw);
      } catch (ex) {
        if (ex instanceof FirebaseError && ex.code === "auth/multi-factor-auth-required") {
          setResolver(getMultiFactorResolver(auth, ex as MultiFactorError));
          return;
        }
        if (ex instanceof FirebaseError && ex.code === "auth/network-request-failed") throw ex;
        // Not a normal login: maybe the first login with the initial password (= id) (9.2).
        if (await tryInitialLogin(accountId, pw)) {
          nav(PATHS.register);
          return;
        }
        setErr(GENERIC);
        return;
      }
      await finish();
    } catch (ex) {
      setErr(reasonOf(ex) === "rate_limited" ? messageOf(ex) : resolver ? messageOf(ex) : GENERIC);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page narrow">
      <h1>로그인</h1>
      <StaffKakaoNotice />
      <p className="muted">부장·위원장·재정부·관리자 계정으로 로그인합니다. 청구서를 쓰는 분은 로그인하지 않아도 됩니다.</p>
      {loc.state?.notice && <p className="ok">{loc.state.notice}</p>}
      <form className="card" onSubmit={submit}>
        {!resolver ? (
          <>
            <div className="field">
              <label htmlFor="login-id">아이디</label>
              <input id="login-id" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="username" value={id} onChange={(e) => setId(e.target.value)} placeholder="예: new-life-evangelism" />
            </div>
            <div className="field">
              <label htmlFor="login-pw">비밀번호</label>
              <input id="login-pw" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
            </div>
            <label className="row" style={{ marginBottom: "0.75rem" }}>
              <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> 이 기기에 로그인 유지 (공용 컴퓨터에서는 끄세요)
            </label>
          </>
        ) : (
          <div className="field">
            <label htmlFor="login-code">인증 앱의 6자리 코드</label>
            <input id="login-code" className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} autoFocus />
            <span className="hint">관리자 계정은 2단계 인증 코드가 필요합니다.</span>
          </div>
        )}
        <ErrorLine msg={err} />
        <button className="btn primary big" style={{ width: "100%" }} disabled={busy || (!resolver ? !id || !pw : code.trim().length !== 6)}>
          {busy ? "확인 중…" : "로그인"}
        </button>
      </form>
      <div className="stack" style={{ marginTop: "1rem" }}>
        <Link to={PATHS.initialLogin}>처음 로그인하시나요? (초기 비밀번호 안내)</Link>
        <Link to={PATHS.passwordForgot}>비밀번호를 잊었어요</Link>
      </div>
    </main>
  );
}

export function InitialLoginPage() {
  const nav = useNavigate();
  const [id, setId] = useState("");
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      if (await tryInitialLogin(id.trim().toLowerCase(), pw)) nav(PATHS.register);
      else setErr(GENERIC);
    } catch (ex) {
      setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page narrow">
      <h1>처음 로그인 (담당자 등록)</h1>
      <StaffKakaoNotice />
      <div className="card stack">
        <p>
          새로 담당을 맡으셨다면, 안내받은 <b>아이디</b>와 <b>처음 비밀번호</b>로 로그인해 등록을 신청합니다. 처음 비밀번호는 <b>아이디와 같습니다</b>.
        </p>
        <p className="muted">
          처음 비밀번호는 계정을 만들거나 리셋한 날부터 14일 동안, 5번 틀리기 전까지만 쓸 수 있습니다. 기한이 지났으면 관리자에게 [등록 권한 재발급]을 요청해 주세요.
        </p>
      </div>
      <form className="card" onSubmit={submit}>
        <div className="field">
          <label htmlFor="il-id">아이디</label>
          <input id="il-id" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={id} onChange={(e) => setId(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="il-pw">처음 비밀번호 (아이디와 같음)</label>
          <input id="il-pw" type="password" value={pw} onChange={(e) => setPw(e.target.value)} />
        </div>
        <ErrorLine msg={err} />
        <button className="btn primary big" style={{ width: "100%" }} disabled={busy || !id || !pw}>
          다음
        </button>
      </form>
      <p style={{ marginTop: "1rem" }}>
        <Link to={PATHS.login}>일반 로그인으로</Link>
      </p>
    </main>
  );
}
