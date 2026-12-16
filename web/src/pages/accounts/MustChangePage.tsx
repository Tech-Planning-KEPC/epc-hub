// /password/must-change: 관리자가 정한 비밀번호를 바꾸는 화면 (design 9.14.2, 9.14.10 A).
// A mustChange login can only do this. In production one holder proof is needed: a code to the registered login
// personal email, or the transfer code the admin handed over. With PASSWORD_FORCE_CHANGE=off (dev) the change is
// optional and [나중에] goes on to the normal screens.
import { useEffect, useRef, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { staffAuth } from "../../lib/firebase";
import { call } from "../../lib/api";
import { useSession } from "../../lib/session";
import { MUST_CHANGE_LATER_KEY } from "../../components/StaffLayout";
import { ErrorLine, NewPasswordFlow, useReauth, type FlowResult } from "./components";
import { fmtTime, messageOf } from "./flows";
import { d7TabMarkerValid, readD7 } from "../../lib/remember/d7";
import { currentLineage, staffSignOutIf } from "../../lib/remember/staffAuthOps";
import { completeD7, D7RecoveryScreen, startD7Change } from "./D7Recovery";
import type { RememberChoice } from "./LoginPages";
import { AppHeader, Button, ChoiceTiles, Field, InlineField, Notice, Spinner } from "../../ui";

interface Info {
  accountId: string;
  label: string;
  mustChange: boolean;
  adminSet: boolean;
  forceOff: boolean;
  mustChangeUntil: number | null;
  aliasMasked: string | null;
  transferCodeUsable: boolean;
}

type ProofKind = "email_code" | "transfer_code";

const CHANGED_NOTICE = "비밀번호를 바꿨습니다. 새 비밀번호로 로그인해 주세요.";

export function MustChangePage() {
  const nav = useNavigate();
  const loc = useLocation() as { state?: { from?: string; remember?: RememberChoice; loginId?: string } };
  const { loading, user, logout, account, finishLogin, rememberCtx, recheck } = useSession();
  const { run, dialog } = useReauth();
  const [info, setInfo] = useState<Info | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [kind, setKind] = useState<ProofKind | null>(null);
  const [code, setCode] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const typedRef = useRef("");

  useEffect(() => {
    if (loading || !user || user.isAnonymous) return;
    call<Info>("getMustChangeInfo")
      .then((i) => {
        setInfo(i);
        setKind(i.aliasMasked ? "email_code" : "transfer_code");
      })
      .catch((e) => setLoadErr(messageOf(e)));
  }, [loading, user]);

  if (loading) {
    return (
      <main className="page narrow auth-page">
        <Spinner /> 불러오는 중…
      </main>
    );
  }
  // After a finished change the sign-out re-renders this page first: go to login WITH the notice.
  if ((!user || user.isAnonymous) && d7TabMarkerValid()) return <D7RecoveryScreen />;
  if (!user || user.isAnonymous) return <Navigate to={PATHS.login} replace state={changed ? { notice: CHANGED_NOTICE } : undefined} />;

  const needProof = !!info?.mustChange;
  const proofReady = !needProof || (kind !== null && code.trim().length > 0);

  async function sendCode() {
    setBusy(true);
    setErr(null);
    try {
      const r = await call<{ sentTo: string; minutes: number }>("sendMustChangeCode");
      setSentTo(r.sentTo);
    } catch (e) {
      setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function start(requestId: string, newPassword: string) {
    const proof = needProof && kind ? { kind, code: code.trim() } : undefined;
    typedRef.current = newPassword;
    // 9.10.2 A/D7: the login screen's check and date carry over; the new uid login keeps that persistence.
    const carried = loc.state?.remember ? { lastDay: loc.state.remember.lastDay, persistence: loc.state.remember.persistence } : undefined;
    return startD7Change({
      uid: staffAuth().currentUser?.uid ?? "", accountId: account?.accountId ?? info?.accountId ?? "", requestId,
      loginId: loc.state?.loginId ?? null, carried, recheck,
      send: (recoveryHash) => run(() => call<FlowResult>("changePassword", { requestId, newPassword, proof, recoveryHash })),
    });
  }

  async function done() {
    setChanged(true);
    try {
      sessionStorage.removeItem(MUST_CHANGE_LATER_KEY);
    } catch {
      /* ignore */
    }
    const m = readD7();
    const r = m ? await completeD7(m, typedRef.current, { finishLogin, rememberCtx }) : (await staffSignOutIf([currentLineage()]), "login" as const);
    typedRef.current = "";
    if (r === "in") nav(PATHS.approverQueue, { replace: true });
    else nav(PATHS.login, { replace: true, state: { notice: CHANGED_NOTICE } });
  }

  function later() {
    try {
      sessionStorage.setItem(MUST_CHANGE_LATER_KEY, "1");
    } catch {
      /* ignore */
    }
    nav(loc.state?.from ?? PATHS.approverQueue, { replace: true });
  }

  return (
    <main className="page narrow auth-page">
      {dialog}
      <AppHeader variant="login" />
      <h1 className="auth-title">비밀번호 바꾸기</h1>
      {loadErr && (
        <div className="card stack">
          <ErrorLine msg={loadErr} />
          <Button onClick={() => void logout().then(() => nav(PATHS.login, { replace: true }))}>로그인 화면으로</Button>
        </div>
      )}
      {!info && !loadErr && (
        <p>
          <Spinner /> 불러오는 중…
        </p>
      )}
      {info && (
        <div className="stack">
          <Notice tone="info">
            {info.label} 계정의 비밀번호를 관리자가 정했습니다. 본인만 아는 새 비밀번호로 바꿔 주세요.
            {info.mustChange && info.mustChangeUntil ? ` ${fmtTime(info.mustChangeUntil)}까지 바꾸지 않으면 이 비밀번호로 로그인할 수 없습니다.` : ""}
          </Notice>
          {!info.mustChange && !info.adminSet && <Notice tone="info">지금은 비밀번호를 꼭 바꾸지 않아도 됩니다.</Notice>}

          {needProof && (
            <div className="card stack">
              <ChoiceTiles<ProofKind>
                legend="본인 확인"
                value={kind}
                onChange={(v) => {
                  setKind(v);
                  setCode("");
                  setErr(null);
                }}
                options={[
                  {
                    value: "email_code",
                    label: "개인 이메일 코드",
                    hint: info.aliasMasked ? `${info.aliasMasked}로 6자리 코드를 보냅니다.` : "등록된 개인 이메일이 없습니다.",
                    disabled: !info.aliasMasked,
                  },
                  {
                    value: "transfer_code",
                    label: "전달 코드",
                    hint: info.transferCodeUsable ? "관리자에게 비밀번호와 함께 받은 8자리 코드입니다." : "쓸 수 없습니다. 관리자에게 다시 요청해 주세요.",
                    disabled: !info.transferCodeUsable,
                  },
                ]}
              />
              {kind === "email_code" && (
                <Field label="개인 이메일로 받은 6자리 코드" hint={sentTo ? `${sentTo}로 보냈습니다. 15분 안에 넣어 주세요.` : undefined}>
                  <InlineField
                    action={
                      <Button onClick={() => void sendCode()} busy={busy} disabled={busy}>
                        {sentTo ? "코드 다시 받기" : "코드 받기"}
                      </Button>
                    }
                  >
                    <input id="mc-email-code" className="ui-input code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
                  </InlineField>
                </Field>
              )}
              {kind === "transfer_code" && (
                <Field label="전달 코드 (8자리)">
                  <input id="mc-transfer-code" className="ui-input code-input" inputMode="numeric" autoComplete="off" maxLength={9} value={code} onChange={(e) => setCode(e.target.value)} />
                </Field>
              )}
              <ErrorLine msg={err} />
            </div>
          )}

          {proofReady ? (
            <NewPasswordFlow
              start={start}
              submitLabel="비밀번호 바꾸기"
              persistKey="mustChange"
              scope={staffAuth().currentUser?.uid ?? ""}
              onDone={() => void done()}
            />
          ) : (
            <p className="muted">본인 확인 코드를 넣으면 새 비밀번호를 정할 수 있습니다.</p>
          )}
          <p className="muted">새 비밀번호는 6자 이상이고, 기본 비밀번호나 관리자가 정한 비밀번호와 달라야 합니다. 바꾸면 다른 기기의 로그인도 모두 끝납니다.</p>
          <div className="row">
            {info.forceOff && <Button onClick={later}>나중에</Button>}
            <Button variant="text" onClick={() => void logout().then(() => nav(PATHS.login, { replace: true }))}>
              로그아웃
            </Button>
          </div>
        </div>
      )}
    </main>
  );
}
