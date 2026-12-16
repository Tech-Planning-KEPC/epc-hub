// Shared UI for the accounts screens: modal, re-auth dialog (9.6/9.10 최근 5분 재인증), new-password flow with
// admin TOTP enrollment (9.11 2-1).
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import QRCode from "qrcode";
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
import { staffAuth } from "../../lib/firebase";
import { staffReauth, type ReauthStep } from "../../lib/remember/staffAuthOps";
import { d7MarkerValidFor, d7TabMarkerValid } from "../../lib/remember/d7";
import { call } from "../../lib/api";
import { callOn, clearStoredRequestId, messageOf, openSideSession, reasonOf, storedRequestId, type SideSession } from "./flows";
import { Button, Field, Notice, Sheet } from "../../ui";
import "./accounts.css";

export function Modal({ title, children, onClose, busy, destructive, initialFocusId, fallbackFocus }: {
  title: string;
  children: ReactNode;
  onClose?: () => void;
  busy?: boolean;
  destructive?: boolean;
  initialFocusId?: string;
  fallbackFocus?: () => HTMLElement | null;
}) {
  return (
    <Sheet open title={title} onCancel={() => onClose?.()} busy={busy || !onClose} fallbackFocus={fallbackFocus}
      footer={<></>} destructive={destructive} initialFocusId={initialFocusId}>
      <div className="acct-modal">{children}</div>
    </Sheet>
  );
}

export function ErrorLine({ msg }: { msg: string | null }) {
  return msg ? (
    <Notice tone="error" live className="acct-error">
      {msg}
    </Notice>
  ) : null;
}

// ---------- re-auth ----------

function ReauthDialog({ onDone, onCancel, fallbackFocus }: {
  onDone: () => void;
  onCancel: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [resolver, setResolver] = useState<Extract<ReauthStep, { kind: "mfa" }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => () => void resolver?.cancel(), [resolver]);
  // 9.10.2 D7: another tab is changing this login's password; a re-auth here may cancel it.
  const d7Elsewhere = !d7TabMarkerValid() && d7MarkerValidFor(staffAuth().currentUser?.uid ?? "");

  const codeInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (resolver) codeInput.current?.focus();
  }, [resolver]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || (resolver ? code.trim().length !== 6 : !pw)) return;
    const user = staffAuth().currentUser;
    if (!user?.email) return onCancel();
    setBusy(true);
    setErr(null);
    try {
      // 9.10.2 E: re-auth on a prepared auth, moved in under the lock (epcStaffAuth follows; D2 from the session load).
      if (resolver) {
        await resolver.finish(code);
      } else {
        const step = await staffReauth(pw);
        if (step.kind === "mfa") {
          setResolver(step);
          return;
        }
      }
      onDone();
    } catch (ex) {
      setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="비밀번호 다시 입력" onClose={onCancel} busy={busy} initialFocusId="reauth-pw" fallbackFocus={fallbackFocus}>
      <form onSubmit={submit}>
        <p className="muted">보안을 위해 비밀번호를 한 번 더 입력해 주세요. 5분 동안 유효합니다.</p>
        {d7Elsewhere && <Notice tone="warn">진행 중인 비밀번호 변경이 취소될 수 있습니다.</Notice>}
        {!resolver ? (
          <Field key="password" label="비밀번호">
            <input id="reauth-pw" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
          </Field>
        ) : (
          <Field key="totp" label="인증 앱의 6자리 코드">
            <input ref={codeInput} id="reauth-code" className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
          </Field>
        )}
        <ErrorLine msg={err} />
        <div className="row">
          <Button onClick={onCancel} disabled={busy}>취소</Button>
          <Button type="submit" variant="primary" block={false} disabled={busy || (!resolver ? !pw : code.trim().length !== 6)}>확인</Button>
        </div>
      </form>
    </Modal>
  );
}

/** Wrap a server call: on `reauth_required`, ask for the password (and TOTP for admins), then retry once. */
export function useReauth() {
  const [pending, setPending] = useState<{ resolve: () => void; reject: (e: Error) => void; trigger: HTMLElement | null } | null>(null);
  async function run<T>(fn: () => Promise<T>): Promise<T> {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    try {
      return await fn();
    } catch (e) {
      if (reasonOf(e) !== "reauth_required") throw e;
      await new Promise<void>((resolve, reject) => setPending({ resolve, reject, trigger }));
      return fn();
    }
  }
  const dialog = pending ? (
    <ReauthDialog
      fallbackFocus={() => pending.trigger}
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
  /** loginEmail: password change only (9.10.2 D7), the new login's Auth address. */
  | { stage: "done"; accountId: string; openAssignments: number; opId: string; opSecret: string; loginEmail?: string | null }
  | { stage: "enroll_totp"; accountId: string; opId: string; opSecret: string; attemptNo: number; uid: string; loginEmail: string; expiresAt: number };

const OP_KEY = "epc.credentialOp";

/**
 * Password form for every credential op (registration complete, reset, change). `start` calls the server with a
 * stable request id (re-pressing after a cut connection continues the same op, or reports it done). The id is kept
 * in sessionStorage under `persistKey`, bound to `scope` (the link token's fingerprint, or the login uid), so a
 * reload of the tab still continues the same op instead of starting one that the finished op made invalid.
 * Admin accounts continue with TOTP enrollment in a side session, then completeCredentialOp.
 */
export function NewPasswordFlow({
  start,
  submitLabel,
  onDone,
  persistKey,
  scope,
  bare,
}: {
  start: (requestId: string, newPassword: string) => Promise<FlowResult>;
  submitLabel: string;
  onDone: (r: { accountId: string; openAssignments: number }) => void;
  persistKey: string;
  scope: string;
  /** Render without its own card (when already inside a Section). */
  bare?: boolean;
}) {
  const requestId = useRef<string>("");
  if (!requestId.current) requestId.current = storedRequestId(persistKey, scope);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [enroll, setEnroll] = useState<Extract<FlowResult, { stage: "enroll_totp" }> | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (pw.length < 6) return setErr("비밀번호는 6자 이상이어야 합니다.");
    if (pw !== pw2) return setErr("두 비밀번호가 서로 다릅니다.");
    setBusy(true);
    setErr(null);
    try {
      const r = await start(requestId.current, pw);
      if (r.stage === "done") {
        sessionStorage.removeItem(OP_KEY);
        clearStoredRequestId(persistKey);
        onDone(r);
      } else {
        sessionStorage.setItem(OP_KEY, JSON.stringify({ opId: r.opId, opSecret: r.opSecret }));
        setEnroll(r);
      }
    } catch (ex) {
      const reason = reasonOf(ex);
      if (reason === "op_expired" || reason === "op_superseded" || reason === "op_conflict") requestId.current = storedRequestId(persistKey, scope, true);
      setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  if (enroll) return <TotpEnroll info={enroll} password={pw} bare={bare} onDone={() => {
          clearStoredRequestId(persistKey);
          onDone({ accountId: enroll.accountId, openAssignments: 0 });
        }} />;

  return (
    <form onSubmit={submit} className={bare ? undefined : "card"}>
      <Field label="새 비밀번호" hint={<>6자 이상. 아이디나 흔한 비밀번호(예: 123456)는 쓸 수 없습니다. 짧은 문장도 좋아요.</>}>
        <input id="np1" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
      </Field>
      <Field label="새 비밀번호 확인">
        <input id="np2" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
      </Field>
      <ErrorLine msg={err} />
      <Button type="submit" variant="primary" block disabled={!pw || !pw2} busy={busy}>
        {submitLabel}
      </Button>
    </form>
  );
}

/** 9.11 2-1: sign in AS the new uid, enroll TOTP, sign out, sign in again with password + TOTP, then switch. */
function TotpEnroll({ info, password, onDone, bare }: { info: Extract<FlowResult, { stage: "enroll_totp" }>; password: string; onDone: () => void; bare?: boolean }) {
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
    <div className={bare ? "stack" : "card stack"}>
      <h2 className="acct-card-title">2단계 인증(인증 앱) 등록</h2>
      <p>관리자 계정은 휴대폰 인증 앱(Google Authenticator, Microsoft Authenticator 등)의 6자리 코드가 있어야 로그인할 수 있습니다.</p>
      <p className="muted">남은 시간: {new Date(info.expiresAt).toLocaleTimeString("ko-KR")}까지</p>
      {step === "intro" && (
        <Button variant="primary" block onClick={() => void begin()} busy={busy} busyLabel="준비 중…">
          인증 앱 등록 시작
        </Button>
      )}
      {step === "scan" && secret && (
        <form onSubmit={enrollCode} className="stack">
          <p>
            1. 인증 앱에서 <b>계정 추가 → QR 코드 스캔</b>으로 아래 QR 코드를 찍으세요. 찍을 수 없으면 <b>설정 키 입력</b>을 고르고 아래 키를 입력하세요. 휴대폰에서 이 화면을 보고 있다면 아래 버튼으로 인증 앱을 바로 열 수 있습니다.
          </p>
          <TotpQr url={secret.generateQrCodeUrl(info.accountId, "임마누엘 지출청구")} />
          <div className="secret-key" aria-label="설정 키">
            {secret.secretKey.replace(/(.{4})/g, "$1 ").trim()}
          </div>
          <a className="btn only-phone" href={secret.generateQrCodeUrl(info.accountId, "임마누엘 지출청구")}>
            인증 앱에서 열기
          </a>
          <Field label="2. 인증 앱에 나온 6자리 코드">
            <input id="totp1" className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
          </Field>
          <ErrorLine msg={err} />
          <Button type="submit" variant="primary" block disabled={busy || code.trim().length !== 6}>등록</Button>
        </form>
      )}
      {step === "confirm" && (
        <form onSubmit={confirm} className="stack">
          <p className="ok">인증 앱이 등록되었습니다.</p>
          <Field label="확인을 위해 인증 앱의 다음 6자리 코드를 넣어 주세요 (방금 쓴 코드가 바뀐 뒤)">
            <input id="totp2" className="code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
          </Field>
          <ErrorLine msg={err} />
          <Button type="submit" variant="primary" block disabled={code.trim().length !== 6} busy={busy}>
            확인하고 마치기
          </Button>
        </form>
      )}
      {step === "intro" && <ErrorLine msg={err} />}
    </div>
  );
}

/** QR of the otpauth:// URL for scanning with the phone's authenticator app (computers; hidden on phones). */
function TotpQr({ url }: { url: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    QRCode.toDataURL(url, { margin: 1, width: 200, errorCorrectionLevel: "M" })
      .then((d) => live && setSrc(d))
      .catch(() => live && setSrc(null));
    return () => {
      live = false;
    };
  }, [url]);
  if (!src) return null;
  return <img className="hide-phone totp-qr" src={src} width={200} height={200} alt="인증 앱으로 찍을 QR 코드" />;
}
