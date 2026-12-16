// 9.10.2 D7 (1.26): own password change (내 정보, 비밀번호 변경 필수 화면) with the recovery secret, the new-uid login
// on a prepared auth, the remember carry-over, and the completion check screen after a reload / lost answer.
import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { useSession, type MyAccount } from "../../lib/session";
import { beginD7, checkD7, clearD7, finishD7, readD7, setD7OpId, type D7Marker, type RecoveryState } from "../../lib/remember/d7";
import { registerDevice, type RememberCtx } from "../../lib/remember/device";
import { RM } from "../../lib/remember/messages";
import { setRememberNotice } from "../../lib/remember/notices";
import { currentLineage, staffSignOutIf } from "../../lib/remember/staffAuthOps";
import type { Lineage, Persistence } from "../../lib/remember/reconcile";
import { AppHeader, Button, Field, Notice, Spinner } from "../../ui";
import { ErrorLine, type FlowResult } from "./components";
import { reasonOf } from "./flows";

/**
 * Wrap a changePassword start: markers + recoveryHash before the call, opId after. start_session_ended clears the
 * markers (G: "비밀번호를 바꾸지 않았습니다") and re-checks the current session (logout only if it is refused).
 */
export async function startD7Change(o: {
  uid: string;
  accountId: string;
  requestId: string;
  loginId: string | null;
  carried?: { lastDay: string | null; persistence: Persistence };
  send: (recoveryHash: string) => Promise<FlowResult>;
  recheck: () => Promise<void>;
}): Promise<FlowResult> {
  const { recoveryHash } = await beginD7(o);
  try {
    const r = await o.send(recoveryHash);
    setD7OpId(r.opId, r.stage === "done" ? r.loginEmail : null);
    return r;
  } catch (e) {
    if (reasonOf(e) === "start_session_ended") {
      clearD7();
      void o.recheck();
    }
    throw e;
  }
}

/**
 * Done: new uid login (same persistence), drop the old uid's records, register again with the carried last day
 * (or say the period ended). Falls back to the login screen when the new login cannot be made here (admin TOTP).
 */
export async function completeD7(
  m: D7Marker,
  newPassword: string,
  s: { finishLogin: () => Promise<MyAccount | null>; rememberCtx: () => RememberCtx | null },
): Promise<"in" | "login"> {
  // E: on failure only this flow's own logins may be signed out: the old uid's login this tab had at the start, and
  // the new uid's login it moved in. Another tab's newer login (another uid, or loginSeq above ours) stays.
  const start = currentLineage();
  const mine: Lineage[] = start && start.uid === m.uid ? [start] : [];
  try {
    const r = await finishD7(m, newPassword, (l) => mine.push(l));
    const me = await s.finishLogin();
    if (r.lastDay && me && !me.mustChange) {
      const ctx = s.rememberCtx();
      if (ctx) void registerDevice(ctx, r.lastDay).catch(() => undefined);
    } else if (r.expired) setRememberNotice({ text: RM.d7Expired });
    return "in";
  } catch {
    clearD7();
    await staffSignOutIf(mine);
    return "login";
  }
}

const CHANGED_NOTICE = "비밀번호를 바꿨습니다. 새 비밀번호로 로그인해 주세요.";

/** The tab marker is valid but there is no login (reload after the switch, lost answer): check and finish. */
export function D7RecoveryScreen() {
  const nav = useNavigate();
  const { finishLogin, rememberCtx } = useSession();
  const [m] = useState<D7Marker | null>(() => readD7());
  const [state, setState] = useState<RecoveryState | "checking" | "error">("checking");
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function check() {
    if (!m) return;
    setState("checking");
    try {
      const st = await checkD7(m);
      setState(st);
      if (st === "unknown" || st === "aborted" || st === "open") {
        clearD7();
        const notice = st === "unknown" ? RM.pwUnknown : st === "aborted" ? RM.pwNotChanged : "비밀번호 변경이 끝나지 않았습니다. 다시 로그인해 처음부터 해 주세요.";
        nav(PATHS.login, { replace: true, state: { notice, noticeTone: "info", lastDay: m.lastDay ?? undefined } });
      }
    } catch {
      setState("error");
    }
  }
  useEffect(() => {
    void check();
  }, []);

  if (!m) return null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!m || !pw) return;
    setBusy(true);
    setErr(null);
    const r = await completeD7(m, pw, { finishLogin, rememberCtx });
    setBusy(false);
    if (r === "in") nav(PATHS.approverQueue, { replace: true });
    else nav(PATHS.login, { replace: true, state: { notice: CHANGED_NOTICE } });
  }

  return (
    <main className="page narrow auth-page">
      <AppHeader variant="login" />
      <h1 className="auth-title">비밀번호 변경 확인</h1>
      {state === "checking" && <p><Spinner /> 비밀번호 변경 결과를 확인하는 중…</p>}
      {state === "error" && (
        <div className="card stack">
          <ErrorLine msg="결과를 확인하지 못했습니다. 연결을 확인해 주세요." />
          <Button onClick={() => void check()}>다시 시도</Button>
        </div>
      )}
      {state === "done" && (
        <form className="card" onSubmit={submit}>
          <Notice tone="success">비밀번호를 바꿨습니다. 새 비밀번호를 다시 넣어 로그인을 마쳐 주세요.</Notice>
          <Field label="새 비밀번호">
            <input id="d7-pw" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />
          </Field>
          <ErrorLine msg={err} />
          <Button type="submit" variant="primary" block busy={busy} disabled={!pw}>로그인</Button>
        </form>
      )}
    </main>
  );
}

/** A password changed elsewhere ended this login (G password_changed) — helper text for screens that sign out. */
export const passwordChangedNotice = CHANGED_NOTICE;
