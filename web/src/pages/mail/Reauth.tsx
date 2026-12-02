// Re-authentication for sensitive admin actions (design 7.2: 최근 5분 안의 재인증, admin TOTP).
// Usage: const reauth = useReauth(); await reauth.run(() => call(...)) — retries once after re-auth when the
// server answers reason "reauth_required".
import { useRef, useState, type ReactNode } from "react";
import {
  EmailAuthProvider,
  getMultiFactorResolver,
  reauthenticateWithCredential,
  TotpMultiFactorGenerator,
  type MultiFactorError,
} from "firebase/auth";
import { auth } from "../../lib/firebase";
import { ApiError } from "../../lib/api";

async function reauthenticate(password: string, code: string) {
  const user = auth.currentUser;
  if (!user?.email) throw new Error("로그인이 필요합니다.");
  try {
    await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
  } catch (e) {
    if ((e as { code?: string }).code !== "auth/multi-factor-auth-required") throw e;
    const resolver = getMultiFactorResolver(auth, e as MultiFactorError);
    const hint = resolver.hints.find((h) => h.factorId === TotpMultiFactorGenerator.FACTOR_ID);
    if (!hint) throw new Error("2단계 인증 정보가 없습니다.");
    await resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code.trim()));
  }
  await auth.currentUser?.getIdToken(true);
}

function authErrorText(e: unknown): string {
  const code = (e as { code?: string }).code ?? "";
  if (code.includes("wrong-password") || code.includes("invalid-credential")) return "비밀번호가 맞지 않습니다.";
  if (code.includes("invalid-verification-code")) return "인증 코드가 맞지 않습니다.";
  if (code.includes("too-many-requests")) return "시도가 너무 많습니다. 잠시 뒤 다시 해 주세요.";
  return e instanceof Error && e.message ? e.message : "다시 인증하지 못했습니다.";
}

export function useReauth() {
  const [open, setOpen] = useState(false);
  const waiter = useRef<{ resolve: () => void; reject: (e: unknown) => void } | null>(null);

  function ask(): Promise<void> {
    setOpen(true);
    return new Promise((resolve, reject) => (waiter.current = { resolve, reject }));
  }

  async function run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ApiError) || e.reason !== "reauth_required") throw e;
      await ask();
      return fn();
    }
  }

  const dialog: ReactNode = open ? (
    <ReauthDialog
      onDone={() => {
        setOpen(false);
        waiter.current?.resolve();
      }}
      onCancel={() => {
        setOpen(false);
        waiter.current?.reject(new Error("취소했습니다."));
      }}
    />
  ) : null;

  return { run, dialog };
}

function ReauthDialog({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div role="dialog" aria-modal="true" style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.35)", display: "grid", placeItems: "center", zIndex: 50, padding: "1rem" }}>
      <form
        className="card stack"
        style={{ width: "min(420px, 100%)" }}
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr(null);
          try {
            await reauthenticate(password, code);
            setPassword("");
            onDone();
          } catch (x) {
            setErr(authErrorText(x));
          } finally {
            setBusy(false);
          }
        }}
      >
        <h2>본인 확인</h2>
        <p className="muted">보안을 위해 비밀번호를 다시 입력해 주세요. 인증 앱을 쓰면 6자리 코드도 넣어 주세요.</p>
        <div className="field">
          <label htmlFor="reauth-pw">비밀번호</label>
          <input id="reauth-pw" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </div>
        <div className="field">
          <label htmlFor="reauth-code">인증 코드 (인증 앱을 쓰는 경우)</label>
          <input id="reauth-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
        </div>
        {err && <p className="error">{err}</p>}
        <div className="row">
          <button className="btn primary" disabled={busy || !password}>확인</button>
          <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>취소</button>
        </div>
      </form>
    </div>
  );
}
