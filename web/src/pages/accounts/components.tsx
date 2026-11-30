// Shared UI for the accounts screens: modal, re-auth dialog (9.6/9.10 최근 5분 재인증), new-password flow with
// admin TOTP enrollment (9.11 2-1).
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  EmailAuthProvider,
  getMultiFactorResolver,
  multiFactor,
  reauthenticateWithCredential,
  signInWithEmailAndPassword,
  signOut,
  TotpMultiFactorGenerator,
  type MultiFactorError,
  type MultiFactorResolver,
  type TotpSecret,
} from "firebase/auth";
import { FirebaseError } from "firebase/app";
import { auth } from "../../lib/firebase";
import { call } from "../../lib/api";
import { callOn, messageOf, newRequestId, openSideSession, reasonOf, type SideSession } from "./flows";
import "./accounts.css";

export function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose?: () => void }) {
  return (
    <div className="modal-back" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.target === e.currentTarget && onClose?.()}>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>{title}</h2>
        {children}
      </div>
    </div>
  );
}

export function ErrorLine({ msg }: { msg: string | null }) {
  return msg ? (
    <p className="error" role="alert">
      {msg}
    </p>
  ) : null;
}

// ---------- re-auth ----------

function ReauthDialog({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [resolver, setResolver] = useState<MultiFactorResolver | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const user = auth.currentUser;
    if (!user?.email) return onCancel();
    setBusy(true);
    setErr(null);
    try {
      if (resolver) {
        await resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(resolver.hints[0].uid, code.trim()));
      } else {
        await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, pw));
      }
      onDone();
    } catch (ex) {
      if (ex instanceof FirebaseError && ex.code === "auth/multi-factor-auth-required") {
        setResolver(getMultiFactorResolver(auth, ex as MultiFactorError));
      } else setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="비밀번호 다시 입력" onClose={onCancel}>
      <form onSubmit={submit}>
        <p className="muted">보안을 위해 비밀번호를 한 번 더 입력해 주세요. 5분 동안 유효합니다.</p>
        {!resolver ? (
          <div className="field">
            <label htmlFor="reauth-pw">비밀번호</label>
            <input id="reauth-pw" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />
          </div>
        ) : (
          <div className="field">
            <label htmlFor="reauth-code">인증 앱의 6자리 코드</label>
            <input id="reauth-code" className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} autoFocus />
          </div>
        )}
        <ErrorLine msg={err} />
        <div className="row">
          <button className="btn primary" disabled={busy || (!resolver ? !pw : code.trim().length !== 6)}>확인</button>
          <button type="button" className="btn" onClick={onCancel}>취소</button>
        </div>
      </form>
    </Modal>
  );
}

/** Wrap a server call: on `reauth_required`, ask for the password (and TOTP for admins), then retry once. */
export function useReauth() {
  const [pending, setPending] = useState<{ resolve: () => void; reject: (e: Error) => void } | null>(null);
  async function run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (reasonOf(e) !== "reauth_required") throw e;
      await new Promise<void>((resolve, reject) => setPending({ resolve, reject }));
      return fn();
    }
  }
  const dialog = pending ? (
    <ReauthDialog
      onDone={() => {
        pending.resolve();
        setPending(null);
      }}
      onCancel={() => {
        pending.reject(new Error("cancelled"));
        setPending(null);
      }}
    />
  ) : null;
  return { run, dialog };
}

export const isCancelled = (e: unknown) => e instanceof Error && e.message === "cancelled";

// ---------- new password + admin TOTP ----------

export type FlowResult =
  | { stage: "done"; accountId: string; openAssignments: number; opId: string; opSecret: string }
  | { stage: "enroll_totp"; accountId: string; opId: string; opSecret: string; attemptNo: number; uid: string; loginEmail: string; expiresAt: number };

const OP_KEY = "epc.credentialOp";

/**
 * Password form for every credential op (registration complete, reset, change). `start` calls the server with a
 * stable request id (re-pressing after a cut connection continues the same op). Admin accounts continue with
 * TOTP enrollment in a side session, then completeCredentialOp.
 */
export function NewPasswordFlow({
  start,
  submitLabel,
  onDone,
}: {
  start: (requestId: string, newPassword: string) => Promise<FlowResult>;
  submitLabel: string;
  onDone: (r: { accountId: string; openAssignments: number }) => void;
}) {
  const requestId = useRef(newRequestId());
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [enroll, setEnroll] = useState<Extract<FlowResult, { stage: "enroll_totp" }> | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (pw.length < 10) return setErr("비밀번호는 10자 이상이어야 합니다.");
    if (pw !== pw2) return setErr("두 비밀번호가 서로 다릅니다.");
    setBusy(true);
    setErr(null);
    try {
      const r = await start(requestId.current, pw);
      if (r.stage === "done") {
        sessionStorage.removeItem(OP_KEY);
        onDone(r);
      } else {
        sessionStorage.setItem(OP_KEY, JSON.stringify({ opId: r.opId, opSecret: r.opSecret }));
        setEnroll(r);
      }
    } catch (ex) {
      const reason = reasonOf(ex);
      if (reason === "op_expired" || reason === "op_superseded" || reason === "op_conflict") requestId.current = newRequestId();
      setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  if (enroll) return <TotpEnroll info={enroll} password={pw} onDone={() => onDone({ accountId: enroll.accountId, openAssignments: 0 })} />;

  return (
    <form onSubmit={submit} className="card">
      <div className="field">
        <label htmlFor="np1">새 비밀번호</label>
        <input id="np1" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
        <span className="hint">10자 이상. 아이디나 흔한 비밀번호(예: 1234567890)는 쓸 수 없습니다. 짧은 문장도 좋습니다.</span>
      </div>
      <div className="field">
        <label htmlFor="np2">새 비밀번호 확인</label>
        <input id="np2" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
      </div>
      <ErrorLine msg={err} />
      <button className="btn primary big" disabled={busy || !pw || !pw2}>
        {busy ? "처리 중…" : submitLabel}
      </button>
    </form>
  );
}

/** 9.11 2-1: sign in AS the new uid, enroll TOTP, sign out, sign in again with password + TOTP, then switch. */
function TotpEnroll({ info, password, onDone }: { info: Extract<FlowResult, { stage: "enroll_totp" }>; password: string; onDone: () => void }) {
  const side = useRef<SideSession | null>(null);
  const [secret, setSecret] = useState<TotpSecret | null>(null);
  const [step, setStep] = useState<"intro" | "scan" | "confirm" | "done">("intro");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function begin() {
    setBusy(true);
    setErr(null);
    try {
      side.current = side.current ?? openSideSession();
      const cred = await signInWithEmailAndPassword(side.current.auth, info.loginEmail, password);
      const session = await multiFactor(cred.user).getSession();
      setSecret(await TotpMultiFactorGenerator.generateSecret(session));
      setStep("scan");
    } catch (ex) {
      setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  async function enrollCode(e: FormEvent) {
    e.preventDefault();
    if (!secret || !side.current?.auth.currentUser) return;
    setBusy(true);
    setErr(null);
    try {
      await multiFactor(side.current.auth.currentUser).enroll(TotpMultiFactorGenerator.assertionForEnrollment(secret, code.trim()), "인증 앱");
      await signOut(side.current.auth);
      setCode("");
      setStep("confirm");
    } catch (ex) {
      setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  async function confirm(e: FormEvent) {
    e.preventDefault();
    const s = side.current;
    if (!s) return;
    setBusy(true);
    setErr(null);
    try {
      try {
        await signInWithEmailAndPassword(s.auth, info.loginEmail, password);
        throw new Error("totp_missing");
      } catch (ex) {
        if (!(ex instanceof FirebaseError && ex.code === "auth/multi-factor-auth-required")) throw ex;
        const resolver = getMultiFactorResolver(s.auth, ex as MultiFactorError);
        await resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(resolver.hints[0].uid, code.trim()));
      }
      try {
        await callOn(s.functions, "completeCredentialOp", { opId: info.opId, attemptNo: info.attemptNo });
      } catch (ex) {
        // Response lost after the switch? Ask whether the op finished (9.11 끊긴 경우).
        const r = await call<{ done: boolean }>("getCredentialOpResult", { opId: info.opId, opSecret: info.opSecret }).catch(() => null);
        if (!r?.done) throw ex;
      }
      sessionStorage.removeItem(OP_KEY);
      await s.dispose();
      side.current = null;
      setStep("done");
      onDone();
    } catch (ex) {
      setErr(ex instanceof Error && ex.message === "totp_missing" ? "인증 앱 등록이 확인되지 않았습니다. 처음부터 다시 해 주세요." : messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card stack">
      <h2 style={{ marginTop: 0 }}>2단계 인증(인증 앱) 등록</h2>
      <p>관리자 계정은 휴대폰 인증 앱(Google Authenticator, Microsoft Authenticator 등)의 6자리 코드가 있어야 로그인할 수 있습니다.</p>
      <p className="muted">남은 시간: {new Date(info.expiresAt).toLocaleTimeString("ko-KR")}까지</p>
      {step === "intro" && (
        <button className="btn primary big" onClick={() => void begin()} disabled={busy}>
          {busy ? "준비 중…" : "인증 앱 등록 시작"}
        </button>
      )}
      {step === "scan" && secret && (
        <form onSubmit={enrollCode} className="stack">
          <p>
            1. 인증 앱에서 <b>계정 추가 → 설정 키 입력</b>을 고르고 아래 키를 입력하세요. 휴대폰에서 이 화면을 보고 있다면 아래 버튼으로 인증 앱을 바로 열 수 있습니다.
          </p>
          <div className="secret-key" aria-label="설정 키">
            {secret.secretKey.replace(/(.{4})/g, "$1 ").trim()}
          </div>
          <a className="btn only-phone" href={secret.generateQrCodeUrl(info.accountId, "임마누엘 지출청구")}>
            인증 앱에서 열기
          </a>
          <div className="field">
            <label htmlFor="totp1">2. 인증 앱에 나온 6자리 코드</label>
            <input id="totp1" className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
          </div>
          <ErrorLine msg={err} />
          <button className="btn primary big" disabled={busy || code.trim().length !== 6}>등록</button>
        </form>
      )}
      {step === "confirm" && (
        <form onSubmit={confirm} className="stack">
          <p className="ok">인증 앱이 등록되었습니다.</p>
          <div className="field">
            <label htmlFor="totp2">확인을 위해 인증 앱의 다음 6자리 코드를 넣어 주세요 (방금 쓴 코드가 바뀐 뒤)</label>
            <input id="totp2" className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
          </div>
          <ErrorLine msg={err} />
          <button className="btn primary big" disabled={busy || code.trim().length !== 6}>
            {busy ? "처리 중…" : "확인하고 마치기"}
          </button>
        </form>
      )}
      {step === "intro" && <ErrorLine msg={err} />}
    </div>
  );
}
