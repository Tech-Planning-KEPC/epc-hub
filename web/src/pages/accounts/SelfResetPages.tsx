// PATHS.passwordSelfReset: 비밀번호를 잊으셨나요? — 로그인용 개인 이메일 확인 코드로 직접 바꾸기 (9.14.8).
// 주소 → 코드 → 새 비밀번호 두 번. 요청 결과는 계정이 있든 없든 같은 문구다. 증명은 이 화면의 메모리에만 둔다.
import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { signInAnonymously, signOut } from "firebase/auth";
import { PATHS } from "@shared/urls";
import { auth } from "../../lib/firebase";
import { call } from "../../lib/api";
import { ErrorLine } from "./components";
import { messageOf, reasonOf } from "./flows";
import { AppHeader, Button, Field, InlineField, Stack } from "../../ui";

export const SELF_RESET_SENT_TEXT = "입력한 정보가 맞으면 등록된 개인 이메일로 확인 코드를 보냈습니다.";
export const SELF_RESET_FALLBACK_TEXT = "코드를 받지 못했으면 관리자에게 비밀번호 변경을 요청하세요.";

/** Self reset errors: a dead code/proof means starting over; everything else uses the shared texts. */
export function selfResetMessage(e: unknown): string {
  const r = reasonOf(e);
  if (r === "link_invalid" || r === "op_expired" || r === "op_superseded" || r === "op_conflict" || r === "op_closed") {
    return "시간이 지났거나 더 이상 쓸 수 없는 확인입니다. 처음부터 다시 해 주세요.";
  }
  return messageOf(e);
}

type Step = { kind: "address" } | { kind: "code"; requestId: string; minutes: number } | { kind: "password"; proof: string };

export function PasswordSelfResetPage() {
  const nav = useNavigate();
  const [ready, setReady] = useState(false);
  const [step, setStep] = useState<Step>({ kind: "address" });
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Anonymous session (App Check + 익명 세션). A signed-in staff session is replaced.
  useEffect(() => {
    const u = auth.currentUser;
    (u?.isAnonymous ? Promise.resolve() : signInAnonymously(auth).then(() => undefined))
      .then(() => setReady(true))
      .catch(() => setErr("잠시 뒤 다시 시도해 주세요. (접속이 많습니다)"));
  }, []);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (ex) {
      setErr(selfResetMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  const restart = () => {
    setStep({ kind: "address" });
    setCode("");
    setPw("");
    setPw2("");
    setErr(null);
  };

  const requestCode = (e?: FormEvent) => {
    e?.preventDefault();
    void act(async () => {
      const r = await call<{ requestId: string; minutes: number }>("requestSelfPasswordReset", { address: address.trim() });
      setCode("");
      setStep({ kind: "code", requestId: r.requestId, minutes: r.minutes });
    });
  };

  const verify = (e: FormEvent) => {
    e.preventDefault();
    if (step.kind !== "code") return;
    void act(async () => {
      const r = await call<{ proof: string }>("verifySelfPasswordReset", { requestId: step.requestId, code: code.trim() });
      setStep({ kind: "password", proof: r.proof });
    });
  };

  const complete = (e: FormEvent) => {
    e.preventDefault();
    if (step.kind !== "password") return;
    if (pw.length < 6) return setErr("비밀번호는 6자 이상이어야 합니다.");
    if (pw !== pw2) return setErr("두 비밀번호가 서로 다릅니다.");
    void act(async () => {
      await call("completeSelfPasswordReset", { proof: step.proof, newPassword: pw });
      await signOut(auth).catch(() => undefined);
      nav(PATHS.login, { replace: true, state: { notice: "비밀번호를 바꿨습니다. 새 비밀번호로 로그인해 주세요." } });
    });
  };

  return (
    <main className="page narrow auth-page">
      <AppHeader variant="login" />
      <h1 className="auth-title">비밀번호를 잊으셨나요?</h1>
      <Stack>
        {step.kind === "address" && (
          <form className="card" onSubmit={requestCode}>
            <p className="muted">로그인용 개인 이메일을 등록한 담당자는 그 주소로 받은 확인 코드로 비밀번호를 직접 바꿀 수 있습니다.</p>
            <Field label="로그인 아이디 또는 로그인용 개인 이메일">
              <input
                id="sr-address"
                type="email"
                inputMode="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="username"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
              />
            </Field>
            <ErrorLine msg={err} />
            <Button type="submit" variant="primary" block disabled={!ready || !address.trim()} busy={busy}>
              확인 코드 받기
            </Button>
          </form>
        )}

        {step.kind === "code" && (
          <form className="card" onSubmit={verify}>
            <p>{SELF_RESET_SENT_TEXT}</p>
            <p className="muted">
              {step.minutes}분 안에 6자리 코드를 넣어 주세요. {SELF_RESET_FALLBACK_TEXT}
            </p>
            <InlineField
                narrow
                action={
                  <Button type="button" disabled={busy} onClick={() => requestCode()}>
                    코드 다시 받기
                  </Button>
                }
              >
                <input
                  id="sr-code"
                  className="code-input ui-input"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  placeholder="6자리 코드"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  aria-label="확인 코드"
                />
              </InlineField>
            <ErrorLine msg={err} />
            <Button type="submit" variant="primary" block disabled={code.trim().length !== 6} busy={busy}>
              확인
            </Button>
            <Button type="button" variant="text" onClick={restart}>
              주소 다시 넣기
            </Button>
          </form>
        )}

        {step.kind === "password" && (
          <form className="card" onSubmit={complete}>
            <p className="ok">확인되었습니다. 15분 안에 새 비밀번호를 정해 주세요. 다른 기기의 로그인은 모두 끝납니다.</p>
            <Field label="새 비밀번호" hint="6자 이상. 아이디, 흔한 비밀번호, 기본 비밀번호는 쓸 수 없습니다.">
              <input id="sr-pw1" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
            </Field>
            <Field label="새 비밀번호 확인">
              <input id="sr-pw2" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
            </Field>
            <ErrorLine msg={err} />
            <Button type="submit" variant="primary" block disabled={!pw || !pw2} busy={busy}>
              비밀번호 바꾸기
            </Button>
            {err && (
              <Button type="button" variant="text" onClick={restart}>
                처음부터 다시
              </Button>
            )}
          </form>
        )}

        <p className="muted">
          로그인용 개인 이메일이 없거나 코드를 받지 못했으면 관리자에게 비밀번호 변경을 요청하세요. <Link to={PATHS.passwordForgot}>승인자에게 재설정 요청하기</Link> ·{" "}
          <Link to={PATHS.login}>로그인으로</Link>
        </p>
      </Stack>
    </main>
  );
}
