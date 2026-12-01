// Claimant email verification (design.md 8.1 step 1, 10.3). New drafts: the claimant types the email.
// Revision/cancel drafts: the email is fixed to the claim's (shown masked). A remembered device skips the code
// unless `forceCode` is set (payee/address changes need a fresh code).
// 8.1 첫 화면: the email field is usable at once; the send button waits for the draft (`draftId` null = not ready,
// labelled "준비 중…"). `status` (preparation state) and `settings` (이 기기 설정) are rendered by the page.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { call, ApiError } from "../../../lib/api";
import { anyDeviceSecrets, deviceSecretFor, rememberDevice } from "../lib/local";

interface Props {
  /** null while the anonymous session and draft are still being prepared (typed email is kept). */
  draftId: string | null;
  maskedEmail?: string; // fixed-email mode
  publicDevice: boolean;
  forceCode?: boolean;
  onVerified: (email: string) => void;
  /** Preparation status shown under the send button (new-claim screen). */
  status?: ReactNode;
  /** Optional device settings line shown under the email field (new-claim screen). */
  settings?: ReactNode;
}

interface VerifyRes {
  verified: boolean;
  email: string;
  deviceSecret: string | null;
}

export function EmailVerify({ draftId, maskedEmail, publicDevice, forceCode, onVerified, status, settings }: Props) {
  const fixed = !!maskedEmail;
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const triedDevice = useRef(false);

  const ready = !!draftId;

  // Turning on public-device mode during verification switches "이 기기 기억하기" off.
  useEffect(() => {
    if (publicDevice) setRemember(false);
  }, [publicDevice]);

  async function tryDevice(secrets: string[], forEmail?: string): Promise<boolean> {
    if (!draftId) return false;
    for (const deviceSecret of secrets) {
      try {
        const r = await call<VerifyRes>("verifyClaimantEmail", { draftId, deviceSecret, email: forEmail });
        onVerified(r.email);
        return true;
      } catch {
        /* not this device/email: fall back to a code */
      }
    }
    return false;
  }

  // Fixed-email mode: try the remembered device once, silently.
  useEffect(() => {
    if (!draftId || !fixed || forceCode || publicDevice || triedDevice.current) return;
    triedDevice.current = true;
    const secrets = anyDeviceSecrets();
    if (secrets.length) {
      setBusy(true);
      void tryDevice(secrets).finally(() => setBusy(false));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftId, fixed, forceCode, publicDevice]);

  async function sendCode() {
    if (!draftId) return;
    setErr(null);
    setMsg(null);
    setBusy(true);
    try {
      if (!fixed && !forceCode && !publicDevice) {
        const s = deviceSecretFor(email);
        if (s && (await tryDevice([s], email))) return;
      }
      await call("sendClaimantEmailCode", fixed ? { draftId } : { draftId, email });
      setSent(true);
      setMsg(`${fixed ? maskedEmail : email.trim()}(으)로 6자리 확인 코드를 보냈습니다. 15분 안에 넣어 주세요. 메일이 안 보이면 스팸함도 확인해 주세요.`);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "코드를 보내지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    if (!draftId) return;
    setErr(null);
    setBusy(true);
    try {
      const r = await call<VerifyRes>("verifyClaimantEmail", { draftId, code: code.trim(), rememberDevice: remember && !publicDevice, publicDevice });
      if (r.deviceSecret) rememberDevice(r.email, r.deviceSecret);
      onVerified(r.email);
    } catch (e) {
      const left = e instanceof ApiError ? e.details?.attemptsLeft : undefined;
      setErr(e instanceof ApiError ? e.message + (typeof left === "number" ? ` (남은 횟수 ${left}번)` : "") : "확인하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card stack">
      <h2 style={{ margin: 0 }}>이메일 확인</h2>
      <p className="muted" style={{ margin: 0 }}>
        {fixed
          ? `청구서에 적힌 이메일(${maskedEmail})로 확인 코드를 보내 본인인지 확인합니다.`
          : "확인된 이메일로만 진행 상황과 조회 링크가 갑니다. 주소를 정확히 넣어 주세요."}
      </p>
      <p className="muted" style={{ margin: 0 }}>같은 이메일로 낸 청구는 같은 청구자의 청구로 보고, 중복 확인과 결재 화면의 비교에 함께 쓰입니다.</p>
      {!fixed && (
        <div className="field">
          <label htmlFor="cl-email">이메일</label>
          <input
            id="cl-email"
            type="email"
            inputMode="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={busy}
            placeholder="name@example.com"
          />
        </div>
      )}
      {settings}
      <div className="row">
        <button
          className="btn primary"
          onClick={sendCode}
          disabled={!ready || busy || (!fixed && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim()))}
        >
          {!ready ? "준비 중…" : sent ? "코드 다시 받기" : "확인 코드 받기"}
        </button>
      </div>
      {status}
      {msg && <p className="ok" style={{ margin: 0 }}>{msg}</p>}
      {sent && (
        <>
          <div className="field">
            <label htmlFor="cl-code">확인 코드 (6자리)</label>
            <input
              id="cl-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              disabled={busy}
            />
          </div>
          <label className="row">
            <input type="checkbox" checked={remember && !publicDevice} disabled={publicDevice} onChange={(e) => setRemember(e.target.checked)} />
            <span>
              이 기기 기억하기 (90일 동안 이 이메일은 다시 묻지 않음)
              {publicDevice && <span className="muted"> — 공용 기기에서는 켤 수 없습니다</span>}
            </span>
          </label>
          <button className="btn primary" onClick={verify} disabled={busy || code.length !== 6}>
            확인
          </button>
        </>
      )}
      {err && <p className="error" style={{ margin: 0 }}>{err}</p>}
    </div>
  );
}
