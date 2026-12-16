// /login (9.1 로그인 방식, 9.14.4 1) 로그인 아이디 -> [다음], 9.14.7 개인 이메일로도 로그인, Q7 관리자 TOTP).
// Step 1 takes only the login id (account email or the registered personal email). getLoginStage answers:
//   password -> password field (TOTP for admins), register -> the registration form, pending -> "검토 중".
import { useEffect, useRef, useState, type FormEvent, type Ref } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { type MultiFactorResolver } from "firebase/auth";
import { FirebaseError } from "firebase/app";
import { PATHS } from "@shared/urls";
import { call } from "../../lib/api";
import { isSessionConnectionError, takeLoginNotice, useSession } from "../../lib/session";
import { finishTiming, markLoginStart, startTiming } from "../../lib/performance";
import { hasLocks, PreparedTimeout, StaleLogin } from "../../lib/remember/authSync";
import {
  commitLogin, currentLineage, disposePrepared, preparedSignIn, preparedTotp, staffSignOutIf, type PreparedSession,
} from "../../lib/remember/staffAuthOps";
import type { Lineage } from "../../lib/remember/reconcile";
import { isLastDayInRange, lastDayBounds } from "../../lib/remember/dates";
import { registerDevice } from "../../lib/remember/device";
import { RM } from "../../lib/remember/messages";
import { setRememberNotice } from "../../lib/remember/notices";
import { AppHeader, Button, Field, Icon, InlineField, Notice, Spinner } from "../../ui";
import { ErrorLine } from "./components";
import { StaffKakaoNotice } from "./KakaoNotice";
import { messageOf, reasonOf, type LoginStage } from "./flows";
import { RegistrationForm } from "./RegisterPages";

/** 9.10.2 A: touch-first devices (phones, tablets) start with the remember box checked, computers unchecked. */
export const touchFirst = () => typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches;

/** Login screen choice handed to the must-change screen (9.10.2 A: the check and date carry over in the tab). */
export interface RememberChoice {
  remember: boolean;
  lastDay: string | null;
  persistence: "local" | "session";
}

const GENERIC = "아이디 또는 비밀번호가 맞지 않습니다.";
const LOGIN_ID_LABEL = "로그인 아이디(이메일)";
const LOGIN_ID_PLACEHOLDER = "예: tech-planning+new-life-evangelism@kepc.org";

type LoginState = { from?: string; notice?: string; noticeTone?: "info" | "success"; blockUntil?: number; lastDay?: string };

export function LoginPage() {
  const nav = useNavigate();
  const rawLoc = useLocation() as { state?: LoginState };
  // 9.10.2 G: the logout reason notice is shown once, even if a staff-screen redirect replaced the state.
  const [kept] = useState<LoginState | null>(() => (rawLoc.state?.notice ? null : (takeLoginNotice() as LoginState | null)));
  const loc = { ...rawLoc, state: kept ? { ...kept, from: rawLoc.state?.from } : rawLoc.state };
  const { finishLogin, loading, user, account, mustChange, logoutPending, rememberCtx } = useSession();
  const [id, setId] = useState("");
  const [stage, setStage] = useState<(LoginStage & { rememberEnabled?: boolean }) | null>(null);
  const [pw, setPw] = useState("");
  const [keep, setKeep] = useState(true);
  const [remember, setRemember] = useState(touchFirst);
  const bounds = lastDayBounds();
  const [lastDay, setLastDay] = useState(() => (loc.state?.lastDay && isLastDayInRange(loc.state.lastDay) ? loc.state.lastDay : bounds.fallback));
  const [dayErr, setDayErr] = useState<string | null>(null);
  const dayInput = useRef<HTMLInputElement>(null);
  const [resolver, setResolver] = useState<MultiFactorResolver | null>(null);
  const prepared = useRef<PreparedSession | null>(null);
  /** The login this screen moved in (E): a failed finish may sign out only this one, never another tab's newer login. */
  const moved = useRef<Lineage | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [retrySession, setRetrySession] = useState(false);
  const [blockUntil, setBlockUntil] = useState(loc.state?.blockUntil ?? 0);
  const [, tick] = useState(0);
  useEffect(() => () => void disposePrepared(prepared.current), []);
  useEffect(() => {
    if (blockUntil <= Date.now()) return;
    const t = setTimeout(() => tick((n) => n + 1), blockUntil - Date.now() + 50);
    return () => clearTimeout(t);
  }, [blockUntil]);
  const blocked = blockUntil > Date.now();

  // 9.10.2 A / F: the remember box and date only when the switch is on (rememberEnabled) and Web Locks exist;
  // otherwise the old "이 기기에 로그인 유지". Admin accounts are known only after the TOTP challenge or the login.
  const rememberMode = stage?.stage === "password" && !!stage.rememberEnabled && hasLocks();
  const adminStep = !!resolver;
  const checked = rememberMode ? remember : keep;
  const persistence: "local" | "session" = checked ? "local" : "session";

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
        nav(PATHS.passwordMustChange, { replace: true, state: { remember: rememberChoice(), loginId: id.trim().toLowerCase() } });
        return;
      }
      await staffSignOutIf([moved.current]);
      moved.current = null;
      // G: a login caught by a just-committed "all devices" boundary: stay, block [로그인] for 5 s.
      if (reasonOf(e) === "session_released") {
        setErr(RM.sessionReleasedJustNow);
        setBlockUntil(Date.now() + 5000);
        return;
      }
      setErr(messageOf(e));
      return;
    }
    if (!me) return;
    if (me.mustChange) {
      nav(PATHS.passwordMustChange, { replace: true, state: { remember: rememberChoice(), loginId: id.trim().toLowerCase() } });
      return;
    }
    // D1 in the background (the first screen does not wait, 13.1). Admins: never extended (A), say so once.
    if (rememberMode && remember) {
      const ctx = rememberCtx();
      if (me.accountType === "admin") setRememberNotice({ text: RM.adminNotAllowed });
      else if (ctx) void registerDevice(ctx, lastDay).catch(() => undefined);
    }
    // 9.13: a new login mail that is not confirmed yet -> show the prompt on 내 정보 (can be closed).
    if (me.loginMailPrompt) nav(PATHS.me, { replace: true, state: { loginMailPrompt: true, from: loc.state?.from ?? PATHS.approverQueue } });
    else nav(loc.state?.from ?? PATHS.approverQueue, { replace: true });
  }

  function rememberChoice(): RememberChoice {
    return { remember: rememberMode && remember, lastDay: rememberMode && remember ? lastDay : null, persistence };
  }

  async function next(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const started = startTiming();
    try {
      setStage(await call<LoginStage & { rememberEnabled?: boolean }>("getLoginStage", { loginId: id.trim().toLowerCase() }));
    } catch (ex) {
      setErr(messageOf(ex));
    } finally {
      finishTiming("login-id", started);
      setBusy(false);
    }
  }

  /** A: out of range -> block [로그인], show the error under the field (aria-describedby) and focus it (§8.5). */
  function checkDay(): boolean {
    if (!rememberMode || !remember || adminStep) return true;
    if (isLastDayInRange(lastDay)) return true;
    setDayErr(RM.outOfRange);
    dayInput.current?.focus();
    return false;
  }

  async function login(e: FormEvent) {
    e.preventDefault();
    if (stage?.stage !== "password" || blocked) return;
    if (!checkDay()) return;
    setBusy(true);
    setErr(null);
    try {
      if (retrySession) return await finish();
      const started = startTiming();
      markLoginStart(started);
      // E: the Firebase login runs on a prepared (in-memory) auth; only the move under the lock changes the
      // shared login, together with the record conversion of the login submit (B).
      if (resolver && prepared.current) {
        const u = await preparedTotp(prepared.current, resolver, code);
        await commitLogin(prepared.current, u, persistence);
        moved.current = currentLineage();
        prepared.current = null;
        finishTiming("login-auth", started);
        return await finish();
      }
      await disposePrepared(prepared.current);
      const r = await preparedSignIn(stage.email, pw);
      prepared.current = r.session;
      if (r.kind === "mfa") {
        setResolver(r.resolver);
        return;
      }
      await commitLogin(r.session, r.user, persistence);
      moved.current = currentLineage();
      prepared.current = null;
      finishTiming("login-auth", started);
      await finish();
    } catch (ex) {
      if (ex instanceof PreparedTimeout || ex instanceof StaleLogin) {
        prepared.current = null;
        setResolver(null);
        setErr(ex instanceof StaleLogin ? "다른 탭에서 로그인 상태가 바뀌었습니다. 다시 로그인해 주세요." : "로그인 응답이 없습니다. 연결을 확인한 뒤 다시 시도해 주세요.");
        return;
      }
      const net = ex instanceof FirebaseError && ex.code === "auth/network-request-failed";
      setErr(reasonOf(ex) === "rate_limited" || net || resolver ? messageOf(ex) : GENERIC);
    } finally {
      setBusy(false);
    }
  }

  function changeId() {
    if (retrySession) void staffSignOutIf([moved.current]);
    moved.current = null;
    void disposePrepared(prepared.current);
    prepared.current = null;
    setRetrySession(false);
    setStage(null);
    setPw("");
    setResolver(null);
    setCode("");
    setErr(null);
    setDayErr(null);
  }

  // Already signed in on this device (e.g. 처음 화면 → 담당자 로그인): go straight to the staff screen.
  // Only before the form is used, so finish() keeps handling the must-change and login-mail steps of a new login.
  // Not while a logout pending (9.10.2 E) is left: that logout must finish first.
  const untouched = !stage && !busy && !resolver;
  if (untouched && !mustChange && !logoutPending) {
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
      {logoutPending && <Notice tone="info" live className="acct-error">{RM.logoutPendingLogin}</Notice>}
      {loc.state?.notice && <Notice tone={loc.state.noticeTone ?? "success"} className="acct-error">{loc.state.notice}</Notice>}

      {stage?.stage === "register" ? (
        <RegistrationForm loginId={stage.loginId} onBack={changeId} />
      ) : (
        <form className="card" onSubmit={stage ? login : next} noValidate>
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
                  {rememberMode ? (
                    <RememberFields
                      checked={remember}
                      onChecked={(v) => { setRemember(v); setDayErr(null); }}
                      lastDay={lastDay}
                      onLastDay={(v) => { setLastDay(v); setDayErr(null); }}
                      error={dayErr}
                      inputRef={dayInput}
                    />
                  ) : (
                    <>
                      <label className="row auth-keep">
                        <input id="login-keep" type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> {RM.keepLegacy}
                      </label>
                      {hasLocks() && <p className="muted auth-keep-note">{RM.otherTabs}</p>}
                    </>
                  )}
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
            <Button type="submit" variant="primary" block disabled={busy || blocked || (!retrySession && (!resolver ? !pw : code.trim().length !== 6))}>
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

/**
 * 9.10.2 A: "□ 이 기기 기억하기" and, when checked, "기억할 마지막 날" (tomorrow .. +365, default +90) with its help.
 * Shared by the login screen and the registration-complete / self-reset screens.
 */
export function RememberFields({ checked, onChecked, lastDay, onLastDay, error, inputRef }: {
  checked: boolean;
  onChecked: (v: boolean) => void;
  lastDay: string;
  onLastDay: (v: string) => void;
  error: string | null;
  inputRef?: Ref<HTMLInputElement>;
}) {
  const bounds = lastDayBounds();
  return (
    <div className="auth-remember">
      <label className="row auth-keep">
        <input id="login-remember" type="checkbox" checked={checked} onChange={(e) => onChecked(e.target.checked)} /> {RM.checkbox}
      </label>
      <p className="muted auth-keep-note">{RM.otherTabs}</p>
      {checked && (
        <>
          <Field label={RM.lastDayLabel} hint={<>{RM.lastDayHelp}<br />{RM.iphone}</>} error={error ?? undefined}>
            <input ref={inputRef} id="login-lastday" type="date" min={bounds.min} max={bounds.max} value={lastDay} onChange={(e) => onLastDay(e.target.value)} />
          </Field>
        </>
      )}
    </div>
  );
}
