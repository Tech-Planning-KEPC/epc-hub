// Re-authentication for sensitive admin actions (design 7.2: 최근 5분 안의 재인증, admin TOTP).
// Usage: const reauth = useReauth(); await reauth.run(() => call(...)) — retries once after re-auth when the
// server answers reason "reauth_required".
import { useRef, useState, type ReactNode } from "react";
import { staffAuth } from "../../lib/firebase";
import { staffReauth } from "../../lib/remember/staffAuthOps";
import { ApiError } from "../../lib/api";

async function reauthenticate(password: string, code: string) {
  const user = staffAuth().currentUser;
  if (!user?.email) throw new Error("로그인이 필요합니다.");
  // 9.10.2 E: prepared auth + move under the lock (other tabs follow epcStaffAuth).
  const step = await staffReauth(password);
  if (step.kind === "mfa") {
    if (code.trim().length !== 6) {
      await step.cancel();
      throw Object.assign(new Error("인증 코드가 맞지 않습니다."), { code: "auth/invalid-verification-code" });
    }
    await step.finish(code);
  }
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
    <div role="dialog" aria-modal="true" className="mail-reauth-backdrop">
      <form
        className="card stack mail-reauth-card"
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
