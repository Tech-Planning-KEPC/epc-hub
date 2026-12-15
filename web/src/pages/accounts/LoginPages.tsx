// /login (9.1 로그인 방식, 9.14.4 1) 로그인 아이디 -> [다음], 9.14.7 개인 이메일로도 로그인, Q7 관리자 TOTP).
// Step 1 takes only the login id (account email or the registered personal email). getLoginStage answers:
//   password -> password field (TOTP for admins), register -> the registration form, pending -> "검토 중".
import { useState, type FormEvent } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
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
import { staffAuth } from "../../lib/firebase";
import { call } from "../../lib/api";
import { isSessionConnectionError, useSession } from "../../lib/session";
import { finishTiming, markLoginStart, startTiming } from "../../lib/performance";
import { AppHeader, Button, Field, Icon, InlineField, Notice, Spinner } from "../../ui";
import { ErrorLine } from "./components";
import { StaffKakaoNotice } from "./KakaoNotice";
import { messageOf, reasonOf, type LoginStage } from "./flows";
import { RegistrationForm } from "./RegisterPages";

const GENERIC = "아이디 또는 비밀번호가 맞지 않습니다.";
const LOGIN_ID_LABEL = "로그인 아이디(이메일)";
const LOGIN_ID_PLACEHOLDER = "예: tech-planning+new-life-evangelism@kepc.org";

export function LoginPage() {
  const nav = useNavigate();
  const loc = useLocation() as { state?: { from?: string; notice?: string } };
  const { finishLogin, loading, user, account, mustChange } = useSession();
  const [id, setId] = useState("");
  const [stage, setStage] = useState<LoginStage | null>(null);
  const [pw, setPw] = useState("");
  const [keep, setKeep] = useState(true);
  const [resolver, setResolver] = useState<MultiFactorResolver | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [retrySession, setRetrySession] = useState(false);

  async function finish() {
    setRetrySession(false);
    let me;
    try {
      me = await finishLogin();
    } catch (e) {
      if (isSessionConnectionError(e)) {
        setRetrySession(true);
        setErr("연결을 확인한 뒤 다시 시도해 주세요.");
        return;
      }
      // 9.14.10 A: a login with an admin-set password only gets the change screen.
      if (reasonOf(e) === "password_change_required") {
        nav(PATHS.passwordMustChange, { replace: true });
        return;
      }
      await signOut(staffAuth());
      setErr(messageOf(e));
      return;
    }
    if (!me) return;
    if (me.mustChange) nav(PATHS.passwordMustChange, { replace: true });
    // 9.13: a new login mail that is not confirmed yet -> show the prompt on 내 정보 (can be closed).
    else if (me.loginMailPrompt) nav(PATHS.me, { replace: true, state: { loginMailPrompt: true, from: loc.state?.from ?? PATHS.approverQueue } });
    else nav(loc.state?.from ?? PATHS.approverQueue, { replace: true });
  }

  async function next(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const started = startTiming();
    try {
      setStage(await call<LoginStage>("getLoginStage", { loginId: id.trim().toLowerCase() }));
    } catch (ex) {
      setErr(messageOf(ex));
    } finally {
      finishTiming("login-id", started);
      setBusy(false);
    }
  }

  async function login(e: FormEvent) {
    e.preventDefault();
    if (stage?.stage !== "password") return;
    setBusy(true);
    setErr(null);
    try {
      if (retrySession) return await finish();
      const started = startTiming();
      markLoginStart(started);
      await setPersistence(staffAuth(), keep ? browserLocalPersistence : browserSessionPersistence);
      if (resolver) {
        await resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(resolver.hints[0].uid, code.trim()));
        finishTiming("login-auth", started);
        return await finish();
      }
      try {
        await signInWithEmailAndPassword(staffAuth(), stage.email, pw);
      } catch (ex) {
        if (ex instanceof FirebaseError && ex.code === "auth/multi-factor-auth-required") {
          setResolver(getMultiFactorResolver(staffAuth(), ex as MultiFactorError));
          return;
        }
        throw ex;
      }
      finishTiming("login-auth", started);
      await finish();
    } catch (ex) {
      const net = ex instanceof FirebaseError && ex.code === "auth/network-request-failed";
      setErr(reasonOf(ex) === "rate_limited" || net || resolver ? messageOf(ex) : GENERIC);
    } finally {
      setBusy(false);
    }
  }

  function changeId() {
    if (retrySession) void signOut(staffAuth());
    setRetrySession(false);
    setStage(null);
    setPw("");
    setResolver(null);
    setCode("");
    setErr(null);
  }

  // Already signed in on this device (e.g. 처음 화면 → 담당자 로그인): go straight to the staff screen.
  // Only before the form is used, so finish() keeps handling the must-change and login-mail steps of a new login.
  const untouched = !stage && !busy && !resolver;
  if (untouched && !mustChange) {
    if (account && user && !user.isAnonymous) return <Navigate to={loc.state?.from ?? PATHS.approverQueue} replace />;
    if (loading) return <main className="page narrow auth-page"><Spinner /> 불러오는 중…</main>;
  }

  const idLocked = !!stage;
  return (
    <main className="page narrow auth-page">
      <Link to={PATHS.home} className="btn text auth-back">
        <Icon name="arrow-left" /> 처음 화면으로
      </Link>
      <AppHeader variant="login" />
      <h1 className="sr-only">로그인</h1>
      <StaffKakaoNotice />
      {loc.state?.notice && <Notice tone="success" className="acct-error">{loc.state.notice}</Notice>}

      {stage?.stage === "register" ? (
        <RegistrationForm loginId={stage.loginId} onBack={changeId} />
      ) : (
        <form className="card" onSubmit={stage ? login : next}>
          {!resolver ? (
            <>
              <Field label={LOGIN_ID_LABEL} hint={idLocked ? undefined : "이메일 주소 전체. 등록한 개인 이메일로도 로그인할 수 있습니다."}>
                {idLocked ? (
                  <InlineField action={<Button variant="text" onClick={changeId}>다른 아이디</Button>}>
                    <input id="login-id" value={id.trim().toLowerCase()} disabled autoComplete="username" />
                  </InlineField>
                ) : (
                  <input
                    id="login-id"
                    inputMode="email"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="username"
                    value={id}
                    onChange={(e) => setId(e.target.value)}
                    placeholder={LOGIN_ID_PLACEHOLDER}
                    autoFocus
                  />
                )}
              </Field>
              {stage?.stage === "pending" && (
                <Notice tone="info" className="acct-error">
                  등록 신청을 검토 중입니다. 승인되면 메일로 알려 드립니다.
                </Notice>
              )}
              {stage?.stage === "password" && (
                <>
                  <Field label="비밀번호">
                    <input id="login-pw" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />
                  </Field>
                  <label className="row auth-keep">
                    <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> 이 기기에 로그인 유지 (공용 컴퓨터에서는 끄세요)
                  </label>
                </>
              )}
            </>
          ) : (
            <Field label="인증 앱의 6자리 코드" hint="관리자 계정은 2단계 인증 코드가 필요합니다.">
              <input id="login-code" className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} autoFocus />
            </Field>
          )}
          <ErrorLine msg={err} />
          {!stage ? (
            <Button type="submit" variant="primary" block disabled={busy || !id.trim()}>
              {busy ? "확인 중…" : "다음"}
            </Button>
          ) : stage.stage === "password" ? (
            <Button type="submit" variant="primary" block disabled={busy || (!retrySession && (!resolver ? !pw : code.trim().length !== 6))}>
              {busy ? "확인 중…" : retrySession ? "다시 시도" : "로그인"}
            </Button>
          ) : null}
        </form>
      )}
      <nav className="auth-links" aria-label="로그인 도움">
        <Link to={PATHS.passwordSelfReset}>비밀번호를 잊으셨나요?</Link>
      </nav>
    </main>
  );
}
