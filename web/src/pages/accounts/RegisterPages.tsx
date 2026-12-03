// /register (-> login), the registration form shown on /login for an unregistered account (9.14.4 2), 9.14.9),
// /register/complete, /password/forgot, /password/complete (9.5, 9.7, 9.11).
import { useEffect, useState, type FormEvent } from "react";
import { Link, Navigate, useNavigate } from "react-router-dom";
import { signInAnonymously, signOut } from "firebase/auth";
import { PATHS } from "@shared/urls";
import { normalizeUsPhone } from "@shared/phone";
import { auth } from "../../lib/firebase";
import { ApiError, call } from "../../lib/api";
import { ErrorLine, NewPasswordFlow, type FlowResult } from "./components";
import { conflictText, messageOf, scopeOf, takeHashToken, type PublicConflict } from "./flows";
import { StaffKakaoNotice } from "./KakaoNotice";
import { AppHeader, Button, Field, FormGrid, InlineField, Notice, Stack } from "../../ui";

/** /register: registration now starts from the login screen (login id -> [다음]). */
export function RegisterPage() {
  return <Navigate to={PATHS.login} replace />;
}

type Step = "form" | "done" | "release_sent" | "release_already";

/**
 * Registration form for an unregistered account (9.14.4 2)). Values live only in this component's memory, never in
 * storage (9.14.9, 31차 F11). The personal email must be verified with a 6-digit code before [등록 신청]; only then does
 * the server say whether the address is already registered on another account.
 */
export function RegistrationForm({ loginId, onBack }: { loginId: string; onBack: () => void }) {
  const [ready, setReady] = useState(false);
  const [name, setName] = useState("");
  const [memberNo, setMemberNo] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [checkId, setCheckId] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [verified, setVerified] = useState(false);
  const [conflict, setConflict] = useState<PublicConflict | null>(null);
  const [step, setStep] = useState<Step>("form");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [codeErr, setCodeErr] = useState<string | null>(null);
  const [codeMsg, setCodeMsg] = useState<string | null>(null);

  // The registration uses its own anonymous session (App Check, rate limits), never a staff session.
  useEffect(() => {
    const u = auth.currentUser;
    (u?.isAnonymous ? Promise.resolve() : signInAnonymously(auth).then(() => undefined))
      .then(() => setReady(true))
      .catch(() => setErr("잠시 뒤 다시 시도해 주세요. (접속이 많습니다)"));
  }, []);

  const nameOk = name.trim().length >= 1 && name.trim().length <= 40;
  const memberOk = /^\d{1,10}$/.test(memberNo.trim());
  const phoneOk = !!normalizeUsPhone(phone);
  const detailsOk = nameOk && memberOk && phoneOk;

  function otherEmail() {
    setEmail("");
    setCheckId(null);
    setCode("");
    setVerified(false);
    setConflict(null);
    setCodeErr(null);
    setCodeMsg(null);
    setErr(null);
  }

  async function sendCode() {
    setBusy(true);
    setCodeErr(null);
    setCodeMsg(null);
    try {
      const r = await call<{ checkId: string; minutes: number }>("sendRegistrationEmailCode", { loginId, email: email.trim().toLowerCase() });
      setCheckId(r.checkId);
      setCode("");
      setCodeMsg(`확인 코드를 보냈습니다. ${r.minutes}분 안에 넣어 주세요. 메일이 안 보이면 스팸함도 확인해 주세요.`);
    } catch (e) {
      setCodeErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    if (!checkId) return;
    setBusy(true);
    setCodeErr(null);
    try {
      const r = await call<{ verified: boolean; conflict: PublicConflict | null }>("verifyRegistrationEmailCode", { checkId, code: code.trim() });
      setVerified(true);
      setCodeMsg(null);
      setConflict(r.conflict);
    } catch (e) {
      setCodeErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!checkId) return;
    setBusy(true);
    setErr(null);
    try {
      await call("submitRegistration", { checkId, name: name.trim(), memberNo: memberNo.trim(), phone });
      await signOut(auth).catch(() => undefined);
      setStep("done");
    } catch (ex) {
      const c = ex instanceof ApiError && ex.reason === "email_taken" ? ((ex.details as { conflict?: PublicConflict } | undefined)?.conflict ?? null) : null;
      if (c) setConflict(c);
      else setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  async function requestRelease() {
    if (!checkId) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await call<{ status: "requested" | "already_requested" | "no_conflict" }>("requestAccountRelease", { checkId, name: name.trim(), memberNo: memberNo.trim(), phone });
      if (r.status === "no_conflict") setConflict(null);
      else setStep(r.status === "requested" ? "release_sent" : "release_already");
    } catch (ex) {
      setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  if (step === "done") {
    return (
      <div className="card stack">
        <Notice tone="success">등록 신청이 접수되었습니다. 위원장(또는 관리자)이 확인한 뒤 메일로 알려 드립니다.</Notice>
        <p className="muted">승인되면 계정 이메일과 개인 이메일로 등록 완료 링크가 갑니다. 승인자가 교회에 등록된 연락처나 대면으로 연락드릴 수 있습니다.</p>
        <Button variant="text" onClick={onBack}>로그인 화면으로</Button>
      </div>
    );
  }
  if (step === "release_sent" || step === "release_already") {
    return (
      <div className="card stack">
        <Notice tone={step === "release_sent" ? "success" : "info"}>
          {step === "release_sent" ? "요청을 보냈습니다. 처리되면 이 이메일로 알려 드립니다. 그 뒤 다시 신청해 주세요." : "이미 요청이 접수되어 있습니다. 처리되면 메일로 알려 드립니다."}
        </Notice>
        <Button variant="text" onClick={onBack}>로그인 화면으로</Button>
      </div>
    );
  }

  return (
    <form className="card" onSubmit={submit}>
      <h2 className="acct-card-title">담당자 등록 신청</h2>
      <p className="muted">이 계정은 아직 담당자가 없습니다. 아래를 적어 신청하면 승인자가 확인한 뒤 등록 완료 링크를 보냅니다. 비밀번호는 승인 뒤 링크에서 정합니다.</p>
      <Stack>
        <Field label="계정 이메일">
          <InlineField action={<Button variant="text" onClick={onBack}>다른 아이디</Button>}>
            <input id="rg-login" value={loginId} disabled />
          </InlineField>
        </Field>
        <FormGrid>
          <Field label="이름" hint="1~40자">
            <input id="rg-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} autoComplete="name" />
          </Field>
          <Field label="교인번호" hint="숫자만">
            <input id="rg-member" inputMode="numeric" value={memberNo} onChange={(e) => setMemberNo(e.target.value.replace(/\D/g, ""))} maxLength={10} />
          </Field>
          <Field label="개인 전화" hint="미국 번호 예: (408) 555-1234">
            <input id="rg-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={20} autoComplete="tel" />
          </Field>
        </FormGrid>
        <Field label="개인 이메일" hint="6자리 확인 코드로 확인합니다. 등록이 끝나면 이 주소로도 로그인하고 알림을 받습니다.">
          <InlineField
            action={
              verified ? (
                <span className="badge ok">확인됨</span>
              ) : (
                <Button disabled={busy || !ready || !email.trim()} onClick={() => void sendCode()}>
                  {checkId ? "코드 다시 받기" : "코드 받기"}
                </Button>
              )
            }
          >
            <input
              id="rg-email"
              type="email"
              inputMode="email"
              autoCapitalize="none"
              value={email}
              disabled={verified}
              onChange={(e) => {
                setEmail(e.target.value);
                setCheckId(null);
                setCodeMsg(null);
              }}
              placeholder="name@example.com"
            />
          </InlineField>
        </Field>
        {checkId && !verified && (
          <Field label="받은 6자리 코드" hint="15분 동안, 5번 틀리기 전까지 쓸 수 있습니다.">
            <InlineField action={<Button disabled={busy || code.trim().length !== 6} onClick={() => void verify()}>확인</Button>}>
              <input id="rg-code" className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
            </InlineField>
          </Field>
        )}
        {codeMsg && <Notice tone="success" live>{codeMsg}</Notice>}
        <ErrorLine msg={codeErr} />
        {conflict && (
          <Notice tone="error" live title="이미 등록된 이메일 주소입니다.">
            이 주소는 <b>{conflictText(conflict)}</b> 계정에 등록되어 있습니다(상태: {conflict.state === "pending" ? "등록 신청 중" : "사용 중"}).
          </Notice>
        )}
        <ErrorLine msg={err} />
        {conflict ? (
          <>
            {!detailsOk && <p className="muted">초기화를 요청하려면 이름, 교인번호, 개인 전화를 먼저 적어 주세요.</p>}
            <Button variant="primary" block disabled={busy || !detailsOk} onClick={() => void requestRelease()}>
              이 계정의 초기화를 요청하기
            </Button>
            <Button block disabled={busy} onClick={otherEmail}>
              다른 이메일 입력하기
            </Button>
          </>
        ) : (
          <Button type="submit" variant="primary" block className="acct-submit" disabled={!ready || !verified || !detailsOk} busy={busy}>
            등록 신청
          </Button>
        )}
      </Stack>
    </form>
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
      intro="이 계정에서 쓸 새 비밀번호를 정하면 등록이 끝납니다. 6자 이상이고 흔한 비밀번호는 쓸 수 없습니다. 관리자 계정은 이어서 인증 앱(2단계 인증)을 등록합니다."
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
      </nav>
    </main>
  );
}
