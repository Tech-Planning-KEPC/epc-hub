// Claimant email verification (design.md 8.1 step 1, 8.3.4 ② 이메일 확인, 10.3 기기 기억 Q53).
// Modes:
//   - "new" (claim form): the claimant types the email. A remembered device for that email (same browser) skips the
//     code; a code verification outside 공용 기기 mode returns a device secret, which is always stored. Under the email
//     field: the one-line notice (before sending) and the "이 기기 설정" line (공용 기기 / [이 기기 잊기]) when the page
//     passes `onPublicDeviceChange`.
//   - "lookup" (내 청구 목록) / "report" (문제 신고): typed email, code only, no device secret or device line.
//   - "revision" / "cancel": the email is fixed to the claim's (shown masked); always a code.
// 8.1 첫 화면: the email field is usable at once; the send button waits for the draft (`draftId` null = not ready,
// labelled "준비 중…"). `status` (preparation state) is rendered under the send button.
// The code is ONE real input (numeric, one-time-code, named "확인 코드 6자리") drawn as six boxes.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { call, ApiError } from "../lib/api";
import { Button, Section } from "../../../ui";
import { anyDeviceSecrets, deviceSecretFor, forgetDeviceSecret, rememberDevice } from "../lib/local";
import { newPrepareRequestId } from "../lib/anon";
import { useT } from "../../../i18n";
import { errorMessage } from "../../../i18n/errors";

export type EmailVerifyMode = "new" | "revision" | "cancel" | "lookup" | "report";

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
  /** Another tab can replace the one open lookup for this UID. */
  onLookupReplaced?: () => void;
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
  const t = useT();
  const publicDevice = !!p.publicDevice;
  const [email, setEmail] = useState(p.initialEmail ?? "");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const reportCodeRequest = useRef<{ id: string; draftId: string; email: string } | null>(null);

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
      const address = email.trim();
      if (mode === "report") {
        const pending = reportCodeRequest.current;
        const id = pending?.draftId === p.draftId && pending.email === address ? pending.id : newPrepareRequestId();
        reportCodeRequest.current = { id, draftId: p.draftId, email: address };
        await call("sendClaimantEmailCode", { draftId: p.draftId, email: address, requestId: id });
        reportCodeRequest.current = null;
      } else {
        await call("sendClaimantEmailCode", fixed ? { draftId: p.draftId } : { draftId: p.draftId, email: address });
      }
      setSent(true);
      setCode("");
      const t = Date.now();
      setNow(t);
      setResendAt(t + RESEND_SECONDS * 1000);
      window.setTimeout(() => document.getElementById("cl-code")?.focus(), 0);
    } catch (e) {
      if (p.onLookupReplaced && e instanceof ApiError && e.reason === "draft_replaced") p.onLookupReplaced();
      else setErr(errorMessage(t, e, "ev.sendFail"));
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
      if (p.onLookupReplaced && e instanceof ApiError && e.reason === "draft_replaced") {
        p.onLookupReplaced();
        return;
      }
      const leftTries = e instanceof ApiError ? e.details?.attemptsLeft : undefined;
      setErr(e instanceof ApiError ? errorMessage(t, e, "ev.verifyFail") + (typeof leftTries === "number" ? ` ${t("ev.triesLeft", { n: leftTries })}` : "") : t("ev.verifyFail"));
    } finally {
      setBusy(false);
    }
  }

  // `hint={null}` turns the lookup default off.
  const hint = p.hint !== undefined ? p.hint : mode === "lookup" ? t("ev.lookupHint") : null;
  const emailOk = fixed || EMAIL_RE.test(email.trim());

  return (
    <Section title={p.title ?? t("ev.title")} className="card email-verify">
      {fixed ? (
        <p className="email-fixed">{p.maskedEmail}</p>
      ) : (
        <div className="ui-field">
          <label htmlFor="cl-email">{t("ev.email")}</label>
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
        <Button variant="primary" onClick={() => void sendCode()} disabled={!ready || !emailOk || (mode === "report" && left > 0)} busy={busy}>
          {!ready ? t("ev.preparing") : t("ev.send")}
          {mode === "report" && left > 0 ? ` ${t("ev.resendLeft", { n: left })}` : null}
        </Button>
      )}
      {p.status}

      {sent && (
        <div className="code-step">
          <p className="ok code-sent" role="status">{t("ev.sent")}</p>
          <div className="ui-field code-field">
            <label htmlFor="cl-code">{t("ev.codeLabel")}</label>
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
            {t("ev.verify")}
          </Button>
          <Button variant="text" className="resend" onClick={() => void sendCode(true)} disabled={busy || left > 0}>
            {t("ev.resend")}{left > 0 ? <span className="resend-left"> {t("ev.resendLeft", { n: left })}</span> : null}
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
  const t = useT();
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
        <p className="device-notice">{t("dev.notice")}</p>
      )}
      <div className="device-settings-row">
        <span className="device-settings-title">{t("dev.title")}</span>
        <label className="row">
          <input type="checkbox" checked={publicDevice} onChange={(e) => onPublicDeviceChange(e.target.checked)} />
          {t("dev.public")}
        </label>
        {remembered && (
          <Button variant="text" className="small-text" onClick={() => void forget()} busy={forgetting}>
            {t("dev.forget")}
          </Button>
        )}
      </div>
      {forgot ? <p className="device-notice" role="status">{t("dev.forgot")}</p> : null}
    </div>
  );
}
