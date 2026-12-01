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
const LOGIN_ID_LABEL = "로그인 아이디(이메일)";
const LOGIN_ID_PLACEHOLDER = "예: tech-planning+new-life-evangelism@kepc.org";

interface InitialChallenge {
  challengeId: string;
  loginId: string;
  password: string;
  message: string;
}

/** initialLogin always answers the same way (9.2): a challenge id and "if correct, a code was sent". */
async function startInitialLogin(loginId: string, password: string): Promise<InitialChallenge> {
  const r = await call<{ challengeId: string; minutes: number; message: string }>("initialLogin", { loginId, password });
  return { challengeId: r.challengeId, loginId, password, message: r.message };
}

/**
 * Second step of the first login: the 6-digit code sent to the login mail. Pressing [확인] again with the same code
 * after a lost answer gets the same register token (9.2 확인 응답 유실).
 */
function InitialCodeStep({ challenge, onChallenge, intro }: { challenge: InitialChallenge; onChallenge: (c: InitialChallenge) => void; intro?: string }) {
  const nav = useNavigate();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  async function verify(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const r = await call<{ token: string; accountId: string; label: string; accountType: string; loginEmail: string; expiresAt: number }>("verifyInitialLogin", {
        challengeId: challenge.challengeId,
        code: code.trim(),
      });
      sessionStorage.setItem(REGISTER_TOKEN_KEY, JSON.stringify(r));
      nav(PATHS.register);
    } catch (ex) {
      setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  async function resend() {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      onChallenge(await startInitialLogin(challenge.loginId, challenge.password));
      setCode("");
      setMsg("입력한 정보가 맞으면 새 코드를 보냈습니다. 이전 코드는 더 쓸 수 없습니다.");
    } catch (ex) {
      setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card" onSubmit={verify}>
      {intro && <p className="muted">{intro}</p>}
      <p>
        {challenge.message} 받는 주소: <b>{challenge.loginId}</b>
      </p>
      <p className="muted">코드는 15분 동안, 5번 틀리기 전까지 쓸 수 있습니다. 메일이 안 보이면 스팸함도 확인해 주세요.</p>
      <div className="field">
        <label htmlFor="il-code">로그인 메일로 받은 6자리 코드</label>
        <input id="il-code" className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
      </div>
      {msg && <p className="ok">{msg}</p>}
      <ErrorLine msg={err} />
      <div className="row">
        <button className="btn primary" disabled={busy || code.trim().length !== 6}>
          확인
        </button>
        <button type="button" className="btn ghost" disabled={busy} onClick={() => void resend()}>
          코드 다시 받기
        </button>
      </div>
    </form>
  );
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
  const [initial, setInitial] = useState<InitialChallenge | null>(null);

  async function finish() {
    let me: { loginMailPrompt?: boolean };
    try {
      me = await call<{ loginMailPrompt?: boolean }>("getMyAccount");
    } catch (e) {
      await signOut(auth);
      setErr(messageOf(e));
      return;
    }
    await refresh();
    // 9.13: a new login mail that is not confirmed yet -> show the prompt on 내 정보 (can be closed).
    if (me.loginMailPrompt) nav(PATHS.me, { replace: true, state: { loginMailPrompt: true, from: loc.state?.from ?? PATHS.approverQueue } });
    else nav(loc.state?.from ?? PATHS.approverQueue, { replace: true });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    setInitial(null);
    const loginId = id.trim().toLowerCase();
    try {
      await setPersistence(auth, keep ? browserLocalPersistence : browserSessionPersistence);
      if (resolver) {
        await resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(resolver.hints[0].uid, code.trim()));
        return await finish();
      }
      const { email } = await call<{ email: string }>("getLoginEmail", { loginId });
      try {
        await signInWithEmailAndPassword(auth, email, pw);
      } catch (ex) {
        if (ex instanceof FirebaseError && ex.code === "auth/multi-factor-auth-required") {
          setResolver(getMultiFactorResolver(auth, ex as MultiFactorError));
          return;
        }
        if (ex instanceof FirebaseError && ex.code === "auth/network-request-failed") throw ex;
        // Not a normal login: maybe the first login with the initial password (= account code) (9.2). The answer is
        // always the same; a code goes to the login mail only when everything is right.
        setErr(GENERIC);
        try {
          setInitial(await startInitialLogin(loginId, pw));
        } catch (ix) {
          if (reasonOf(ix) === "rate_limited") setErr(messageOf(ix));
        }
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
              <label htmlFor="login-id">{LOGIN_ID_LABEL}</label>
              <input id="login-id" inputMode="email" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="username" value={id} onChange={(e) => setId(e.target.value)} placeholder={LOGIN_ID_PLACEHOLDER} />
              <span className="hint">메일 주소 전체를 넣습니다.</span>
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
      {initial && !resolver && (
        <InitialCodeStep
          challenge={initial}
          onChallenge={setInitial}
          intro="처음 로그인(담당자 등록)이라면 아래에 확인 코드를 넣어 주세요. 이미 쓰던 계정이면 이 안내는 무시하고 아이디와 비밀번호를 다시 확인해 주세요."
        />
      )}
      <div className="stack" style={{ marginTop: "1rem" }}>
        <Link to={PATHS.initialLogin}>처음 로그인하시나요? (초기 비밀번호 안내)</Link>
        <Link to={PATHS.passwordForgot}>비밀번호를 잊었어요</Link>
      </div>
    </main>
  );
}

export function InitialLoginPage() {
  const [id, setId] = useState("");
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [initial, setInitial] = useState<InitialChallenge | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      setInitial(await startInitialLogin(id.trim().toLowerCase(), pw));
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
          새로 담당을 맡으셨다면, 안내받은 <b>로그인 아이디(메일 주소)</b>와 <b>처음 비밀번호</b>로 로그인해 등록을 신청합니다. 처음 비밀번호는 <b>계정 코드</b>입니다. 예를 들어 로그인 아이디가{" "}
          <code>tech-planning+new-life-evangelism@kepc.org</code>이면 처음 비밀번호는 <code>new-life-evangelism</code>입니다.
        </p>
        <p>
          맞게 넣으면 <b>로그인 메일</b>로 6자리 확인 코드가 갑니다. 그 메일함을 볼 수 있어야 등록을 신청할 수 있습니다.
        </p>
        <p className="muted">
          처음 비밀번호는 계정을 만들거나 리셋한 날부터 14일 동안, 5번 틀리기 전까지만 쓸 수 있습니다. 기한이 지났으면 관리자에게 [등록 권한 재발급]을 요청해 주세요.
        </p>
      </div>
      {!initial ? (
        <form className="card" onSubmit={submit}>
          <div className="field">
            <label htmlFor="il-id">{LOGIN_ID_LABEL}</label>
            <input id="il-id" inputMode="email" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="username" value={id} onChange={(e) => setId(e.target.value)} placeholder={LOGIN_ID_PLACEHOLDER} />
          </div>
          <div className="field">
            <label htmlFor="il-pw">처음 비밀번호 (계정 코드)</label>
            <input id="il-pw" type="password" value={pw} onChange={(e) => setPw(e.target.value)} />
          </div>
          <ErrorLine msg={err} />
          <button className="btn primary big" style={{ width: "100%" }} disabled={busy || !id || !pw}>
            확인 코드 받기
          </button>
        </form>
      ) : (
        <>
          <InitialCodeStep challenge={initial} onChallenge={setInitial} />
          <button className="btn ghost" onClick={() => setInitial(null)}>
            아이디·비밀번호 다시 넣기
          </button>
        </>
      )}
      <p style={{ marginTop: "1rem" }}>
        <Link to={PATHS.login}>일반 로그인으로</Link>
      </p>
    </main>
  );
}
