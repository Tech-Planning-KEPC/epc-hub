// Claimant email verification (design.md 8.1 step 1, 8.3.4 ② 이메일 확인, 10.3 기기 기억 Q53).
// Modes:
//   - "new" (claim form): the claimant types the email. A remembered device for that email (same browser) skips the
//     code; a code verification outside 공용 기기 mode returns a device secret, which is always stored. Under the email
//     field: the one-line notice (before sending) and the "이 기기 설정" line (공용 기기 / [이 기기 잊기]) when the page
//     passes `onPublicDeviceChange`.
//   - "lookup" (내 청구 목록): typed email, code only; no device secret is used or saved, no device line.
//   - "revision" / "cancel": the email is fixed to the claim's (shown masked); always a code.
// 8.1 첫 화면: the email field is usable at once; the send button waits for the draft (`draftId` null = not ready,
// labelled "준비 중…"). `status` (preparation state) is rendered under the send button.
// The code is ONE real input (numeric, one-time-code, named "확인 코드 6자리") drawn as six boxes.
import { useEffect, useState, type ReactNode } from "react";
import { call, ApiError } from "../../../lib/api";
import { Button, Section } from "../../../ui";
import { anyDeviceSecrets, deviceSecretFor, forgetDeviceSecret, rememberDevice } from "../lib/local";

export type EmailVerifyMode = "new" | "revision" | "cancel" | "lookup";

/** What onVerified receives. `expiresAt`: the draft's (lookup: the list's 30-minute) end, from the server. */
export interface EmailVerifiedResult {
  email: string;
  via: "code" | "device";
  expiresAt: number | null;
}

interface Props {
  /** null while the anonymous session and draft are still being prepared (typed email is kept). */
  draftId: string | null;
  /** Default: "cancel" when `maskedEmail` is given, else "new". */
  mode?: EmailVerifyMode;
  /** revision/cancel: the claim's email, masked. */
  maskedEmail?: string;
  /** Email to start with (e.g. going back to the code after the device verification was lost). */
  initialEmail?: string;
  /** new: 공용 기기 mode (no device secret is used or created). */
  publicDevice?: boolean;
  /** new: shows the "이 기기 설정" line; called when the 공용 기기 box changes. */
  onPublicDeviceChange?: (on: boolean) => void;
  onVerified: (r: EmailVerifiedResult) => void;
  /** Preparation status shown under the send button (new-claim screen). */
  status?: ReactNode;
  /** One line under the email field (lookup default: "제출할 때 쓴 이메일을 넣어 주세요."; null = none). */
  hint?: ReactNode;
  title?: ReactNode;
  /** @deprecated revision/cancel/lookup always use a code; kept so older callers compile. */
  forceCode?: boolean;
}

interface VerifyRes {
  verified: boolean;
  email: string;
  deviceSecret: string | null;
  expiresAt: number | null;
}

const RESEND_SECONDS = 60;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
/** Device answers after which a code is needed instead (10.3). */
const DEVICE_FALLBACK = new Set(["device_not_allowed", "device_not_recognized", "device_verification_lost"]);

export function EmailVerify(p: Props) {
  const mode: EmailVerifyMode = p.mode ?? (p.maskedEmail ? "cancel" : "new");
  const fixed = mode === "revision" || mode === "cancel";
  const isNew = mode === "new";
  const publicDevice = !!p.publicDevice;
  const [email, setEmail] = useState(p.initialEmail ?? "");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  const ready = !!p.draftId;
  const left = Math.max(0, Math.ceil((resendAt - now) / 1000));

  useEffect(() => {
    if (!resendAt) return;
    const t = window.setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= resendAt) window.clearInterval(t);
    }, 1000);
    return () => window.clearInterval(t);
  }, [resendAt]);

  /** new mode only: this browser remembers the typed email → verify without a code. */
  async function tryDevice(): Promise<boolean> {
    const secret = deviceSecretFor(email);
    if (!p.draftId || !secret) return false;
    try {
      const r = await call<VerifyRes>("verifyClaimantEmail", { draftId: p.draftId, deviceSecret: secret, email: email.trim() });
      p.onVerified({ email: r.email, via: "device", expiresAt: r.expiresAt ?? null });
      return true;
    } catch (e) {
      const reason = e instanceof ApiError ? e.reason : "";
      // An expired or revoked record is of no more use on this browser.
      if (reason === "device_not_recognized" || reason === "device_verification_lost") forgetDeviceSecret(email);
      if (!DEVICE_FALLBACK.has(reason) && reason) throw e;
      return false;
    }
  }

  async function sendCode(isResend = false) {
    if (!p.draftId) return;
    setErr(null);
    setBusy(true);
    try {
      if (isNew && !publicDevice && !isResend && (await tryDevice())) return;
      await call("sendClaimantEmailCode", fixed ? { draftId: p.draftId } : { draftId: p.draftId, email: email.trim() });
      setSent(true);
      setCode("");
      const t = Date.now();
      setNow(t);
      setResendAt(t + RESEND_SECONDS * 1000);
      window.setTimeout(() => document.getElementById("cl-code")?.focus(), 0);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "코드를 보내지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    if (!p.draftId || code.length !== 6) return;
    setErr(null);
    setBusy(true);
    try {
      const r = await call<VerifyRes>("verifyClaimantEmail", {
        draftId: p.draftId,
        code,
        publicDevice: isNew && publicDevice ? true : undefined,
      });
      // 10.3 기기 기억: a new claim's code verification outside public mode returns a secret; always keep it.
      if (isNew && !publicDevice && r.deviceSecret) rememberDevice(r.email, r.deviceSecret);
      p.onVerified({ email: r.email, via: "code", expiresAt: r.expiresAt ?? null });
    } catch (e) {
      const leftTries = e instanceof ApiError ? e.details?.attemptsLeft : undefined;
      setErr(e instanceof ApiError ? e.message + (typeof leftTries === "number" ? ` (남은 횟수 ${leftTries}번)` : "") : "확인하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  // `hint={null}` turns the lookup default off.
  const hint = p.hint !== undefined ? p.hint : mode === "lookup" ? "제출할 때 쓴 이메일을 넣어 주세요." : null;
  const emailOk = fixed || EMAIL_RE.test(email.trim());

  return (
    <Section title={p.title ?? "이메일 확인"} className="card email-verify">
      {fixed ? (
        <p className="email-fixed">{p.maskedEmail}</p>
      ) : (
        <div className="ui-field">
          <label htmlFor="cl-email">이메일</label>
          <input
            id="cl-email"
            type="email"
            inputMode="email"
            autoComplete="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              // A different address needs its own code.
              if (sent) {
                setSent(false);
                setCode("");
              }
            }}
            disabled={busy}
            placeholder="name@example.com"
            aria-describedby={hint ? "cl-email-hint" : undefined}
          />
          {hint ? <p className="ui-field-hint" id="cl-email-hint">{hint}</p> : null}
        </div>
      )}
      {isNew && p.onPublicDeviceChange ? (
        <DeviceSettings publicDevice={publicDevice} onPublicDeviceChange={p.onPublicDeviceChange} showNotice={!sent} />
      ) : null}

      {!sent && (
        <Button variant="primary" onClick={() => void sendCode()} disabled={!ready || !emailOk} busy={busy}>
          {!ready ? "준비 중…" : "확인 코드 받기"}
        </Button>
      )}
      {p.status}

      {sent && (
        <div className="code-step">
          <p className="ok code-sent" role="status">6자리 코드를 보냈어요</p>
          <div className="ui-field code-field">
            <label htmlFor="cl-code">확인 코드 6자리</label>
            <div className="code-boxes">
              <input
                id="cl-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]*"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void verify();
                }}
                disabled={busy}
              />
              <div className="code-cells" aria-hidden="true">
                {Array.from({ length: 6 }, (_, i) => (
                  <span key={i} className={i === Math.min(code.length, 5) ? "code-cell current" : "code-cell"}>
                    {code[i] ?? ""}
                  </span>
                ))}
              </div>
            </div>
          </div>
          <Button variant="primary" onClick={() => void verify()} disabled={code.length !== 6} busy={busy}>
            확인
          </Button>
          <Button variant="text" className="resend" onClick={() => void sendCode(true)} disabled={busy || left > 0}>
            코드 다시 받기{left > 0 ? <span className="resend-left"> ({left}초)</span> : null}
          </Button>
        </div>
      )}
      {err && (
        <p className="error" role="alert">
          {err}
        </p>
      )}
    </Section>
  );
}

/**
 * "이 기기 설정" line (8.1 첫 화면 표시, 10.3): the 공용 기기 box and [이 기기 잊기]. `showNotice` adds, before a code is
 * sent, the one line about remembering the email for 90 days.
 */
export function DeviceSettings({
  publicDevice,
  onPublicDeviceChange,
  showNotice,
}: {
  publicDevice: boolean;
  onPublicDeviceChange: (on: boolean) => void;
  showNotice?: boolean;
}) {
  const [remembered, setRemembered] = useState(() => anyDeviceSecrets().length > 0);
  const [forgetting, setForgetting] = useState(false);
  const [forgot, setForgot] = useState(false);

  async function forget() {
    setForgetting(true);
    await Promise.all(anyDeviceSecrets().map((deviceSecret) => call("forgetDevice", { deviceSecret }).catch(() => undefined)));
    forgetDeviceSecret();
    setForgetting(false);
    setRemembered(false);
    setForgot(true);
  }

  return (
    <div className="device-settings">
      {showNotice && !publicDevice && (
        <p className="device-notice">이 브라우저에서 90일 동안 이메일을 기억합니다. 함께 쓰는 기기라면 공용 기기를 선택하세요.</p>
      )}
      <div className="device-settings-row">
        <span className="device-settings-title">이 기기 설정</span>
        <label className="row">
          <input type="checkbox" checked={publicDevice} onChange={(e) => onPublicDeviceChange(e.target.checked)} />
          공용 기기 (이 기기에 저장 안 함)
        </label>
        {remembered && (
          <Button variant="text" className="small-text" onClick={() => void forget()} busy={forgetting}>
            이 기기 잊기
          </Button>
        )}
      </div>
      {forgot ? <p className="device-notice" role="status">이 기기를 잊었습니다.</p> : null}
    </div>
  );
}
