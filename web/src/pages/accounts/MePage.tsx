// /me: 내 정보 (9.6), 로그인용 개인 이메일 (9.14.7), 알림 이메일 (9.8, 최대 5개, 코드 확인), 비밀번호 변경 (9.11, 새 로그인 계정).
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { LIMITS } from "@shared/constants";
import { PATHS } from "@shared/urls";
import { staffAuth } from "../../lib/firebase";
import { call } from "../../lib/api";
import { useSession } from "../../lib/session";
import { StaffLayout } from "../../components/StaffLayout";
import { ErrorLine, NewPasswordFlow, isCancelled, useReauth, type FlowResult } from "./components";
import { ACCOUNT_TYPE_TEXT, fmtTime, messageOf } from "./flows";
import { Field, InlineField, LinkButton, PageTitle } from "../../ui";
import { readD7 } from "../../lib/remember/d7";
import { currentLineage, staffSignOutIf } from "../../lib/remember/staffAuthOps";
import { completeD7, passwordChangedNotice, startD7Change } from "./D7Recovery";
import { RememberedDevicesCard } from "./RememberedDevices";
import { SignatureLibraryPanel } from "../signatures/SignatureLibraryPanel";
import { approvalReturnTarget } from "../signatures/api";

interface MyEmail {
  emailId: string;
  email: string;
  status: "pending" | "verified";
  addedAt: number | null;
  verifiedAt: number | null;
  loginMail?: boolean;
}

interface MeInfo {
  holderPhone: string | null;
  holderName: string | null;
  loginId: string | null;
  loginMailVerified?: boolean;
  loginMailPrompt?: boolean;
}

function Profile({ me }: { me: MeInfo | null }) {
  const { account, refresh } = useSession();
  const [name, setName] = useState(account?.holderName ?? "");
  const [phone, setPhone] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!me) return;
    setPhone(me.holderPhone ?? "");
    setName(me.holderName ?? "");
  }, [me]);
  async function save(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setMsg(null);
    try {
      await call("updateMyProfile", { holderName: name, holderPhone: phone });
      await refresh();
      setMsg("저장했습니다.");
    } catch (ex) {
      setErr(messageOf(ex));
    }
  }
  if (!account) return null;
  return (
    <form className="card" onSubmit={save}>
      <h2 className="acct-card-title">내 정보</h2>
      <p className="muted">
        {account.label} · {ACCOUNT_TYPE_TEXT[account.accountType]} 계정 · 계정 코드 <code>{account.accountId}</code>
      </p>
      {me?.loginId && (
        <p className="muted">
          로그인 아이디 <code>{me.loginId}</code> (관리자만 바꿀 수 있습니다)
        </p>
      )}
      <Field label="담당자 이름">
        <input id="me-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} />
      </Field>
      <Field label="전화번호">
        <input id="me-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={30} />
      </Field>
      {msg && <p className="ok">{msg}</p>}
      <ErrorLine msg={err} />
      <button className="btn primary" disabled={!name.trim()}>저장</button>
    </form>
  );
}

interface MyAlias {
  alias: { email: string; setAt: number | null; changedAt: number | null } | null;
  recentlyChanged: boolean;
  change: { requestId: string; email: string; expiresAt: number } | null;
}

interface AliasConflict {
  label: string;
  accountType: string;
  state: "active" | "pending";
  kind: "primary" | "alias";
}

/**
 * 9.14.7 로그인용 개인 이메일: 보기, 코드로 바꾸기, 지우기. 같은 주소가 다른 계정에 있으면 코드 확인 뒤에만
 * 그 계정의 이름·직책·상태를 보여 주고 초기화 요청(9.14.9)이나 다른 주소를 고르게 한다.
 */
function LoginAlias({ reloadKey }: { reloadKey: number }) {
  const { run, dialog } = useReauth();
  const [info, setInfo] = useState<MyAlias | null>(null);
  const [editing, setEditing] = useState(false);
  const [email, setEmail] = useState("");
  const [change, setChange] = useState<{ requestId: string; email: string } | null>(null);
  const [code, setCode] = useState("");
  const [conflict, setConflict] = useState<{ info: AliasConflict; proof: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const load = async () => {
    const r = await call<MyAlias>("getMyLoginAlias");
    setInfo(r);
    if (r.change) {
      setChange({ requestId: r.change.requestId, email: r.change.email });
      setEditing(true);
    }
  };
  useEffect(() => {
    void load().catch((e) => setErr(messageOf(e)));
  }, [reloadKey]);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      if (!isCancelled(e)) setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const reset = () => {
    setEditing(false);
    setChange(null);
    setConflict(null);
    setEmail("");
    setCode("");
  };

  const start = (address: string) =>
    act(async () => {
      const r = await run(() => call<{ requestId: string; email: string; minutes: number }>("startLoginAliasChange", { email: address.trim() }));
      setChange({ requestId: r.requestId, email: r.email });
      setConflict(null);
      setCode("");
      setMsg(`${r.email}로 6자리 코드를 보냈습니다. ${r.minutes}분 안에 넣어 주세요.`);
    });

  const verify = (e: FormEvent) => {
    e.preventDefault();
    if (!change) return;
    void act(async () => {
      const r = await call<{ status: "changed" } | { status: "conflict"; conflict: AliasConflict; releaseProof: string }>("verifyLoginAliasChange", {
        requestId: change.requestId,
        code: code.trim(),
      });
      if (r.status === "conflict") {
        setConflict({ info: r.conflict, proof: r.releaseProof });
        return;
      }
      reset();
      await load();
      setMsg("로그인용 개인 이메일을 바꿨습니다. 이전 주소와 새 주소로 안내 메일을 보냈습니다.");
    });
  };

  const remove = () => {
    if (!info?.alias) return;
    if (!window.confirm(`${info.alias.email} 주소로는 더 이상 로그인할 수 없게 됩니다. 지울까요?`)) return;
    void act(async () => {
      await run(() => call("removeLoginAlias"));
      await load();
      setMsg("지웠습니다. 그 주소로 안내 메일을 보냈습니다.");
    });
  };

  const requestRelease = () => {
    if (!conflict) return;
    void act(async () => {
      await call("requestAccountRelease", { aliasChangeProof: conflict.proof });
      reset();
      setMsg("요청을 보냈습니다. 처리되면 그 이메일로 알려 드립니다. 그 뒤 다시 바꿔 주세요.");
    });
  };

  const a = info?.alias ?? null;
  return (
    <div className="card">
      {dialog}
      <h2 className="acct-card-title">로그인용 개인 이메일</h2>
      <p className="muted">로그인 아이디 대신 이 주소로도 같은 비밀번호로 로그인할 수 있고, 비밀번호를 잊었을 때 이 주소로 받은 코드로 직접 바꿀 수 있습니다. 바꾸거나 지울 때는 비밀번호를 다시 입력합니다.</p>
      {info && !a && <p>등록된 로그인용 개인 이메일이 없습니다.</p>}
      {a && (
        <div className="email-row">
          <span className="addr">{a.email}</span>
          {a.changedAt && <span className="muted">바꾼 때 {fmtTime(a.changedAt)}</span>}
        </div>
      )}
      {info?.recentlyChanged && <p className="muted">주소를 바꾼 뒤 72시간 동안은 이 주소로 비밀번호를 직접 바꿀 수 없습니다.</p>}
      <p className="muted">알림 이메일 목록에서 같은 주소를 지워도 로그인용 개인 이메일은 지워지지 않습니다.</p>

      {!editing && (
        <div className="row">
          <button className="btn" disabled={busy || !info} onClick={() => setEditing(true)}>
            {a ? "바꾸기" : "등록하기"}
          </button>
          {a && (
            <button className="btn ghost" disabled={busy} onClick={remove}>
              지우기
            </button>
          )}
        </div>
      )}

      {editing && !change && (
        <form
          className="acct-inline-form"
          onSubmit={(ev) => {
            ev.preventDefault();
            void start(email);
          }}
        >
          <InlineField
            action={
              <>
                <button className="btn primary" disabled={busy || !email.trim()}>
                  코드 받기
                </button>
                <button type="button" className="btn ghost" disabled={busy} onClick={reset}>
                  취소
                </button>
              </>
            }
          >
            <input type="email" inputMode="email" autoCapitalize="none" placeholder="새 개인 이메일" aria-label="새 개인 이메일" value={email} onChange={(e) => setEmail(e.target.value)} className="ui-input" />
          </InlineField>
        </form>
      )}

      {change && !conflict && (
        <form onSubmit={verify}>
          <p>
            <span className="addr">{change.email}</span>로 보낸 6자리 코드를 넣어 주세요.
          </p>
          <InlineField
            narrow
            action={
              <>
                <button className="btn primary" disabled={busy || code.trim().length !== 6}>
                  확인
                </button>
                <button type="button" className="btn ghost" disabled={busy} onClick={() => void start(change.email)}>
                  코드 다시 받기
                </button>
                <button type="button" className="btn ghost" disabled={busy} onClick={reset}>
                  취소
                </button>
              </>
            }
          >
            <input className="code-input ui-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="6자리 코드" aria-label="확인 코드" value={code} onChange={(e) => setCode(e.target.value)} />
          </InlineField>
        </form>
      )}

      {conflict && (
        <div className="stack">
          <p className="warn">이미 등록된 이메일 주소입니다.</p>
          <p>
            이 주소는 <b>{conflict.info.label}</b> ({ACCOUNT_TYPE_TEXT[conflict.info.accountType] ?? conflict.info.accountType}) 계정에 등록되어 있습니다(상태:{" "}
            {conflict.info.state === "active" ? "사용 중" : "등록 신청 중"}).
          </p>
          {conflict.info.kind === "primary" && <p className="muted">그 계정의 로그인 아이디라서 초기화해도 주소가 풀리지 않습니다. 다른 이메일을 쓰세요.</p>}
          <div className="row">
            {conflict.info.kind === "alias" && (
              <button className="btn" disabled={busy} onClick={requestRelease}>
                이 계정의 초기화를 요청하기
              </button>
            )}
            <button
              className="btn ghost"
              disabled={busy}
              onClick={() => {
                setConflict(null);
                setChange(null);
                setEmail("");
                setCode("");
              }}
            >
              다른 이메일 입력하기
            </button>
          </div>
        </div>
      )}

      {msg && <p className="ok">{msg}</p>}
      <ErrorLine msg={err} />
    </div>
  );
}

function NotifyEmails({ reloadKey, onChanged }: { reloadKey: number; onChanged: () => void }) {
  const { run, dialog } = useReauth();
  const [emails, setEmails] = useState<MyEmail[]>([]);
  const [newEmail, setNewEmail] = useState("");
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const load = async () => setEmails((await call<{ emails: MyEmail[] }>("listMyNotifyEmails")).emails);
  useEffect(() => {
    void load().catch((e) => setErr(messageOf(e)));
  }, [reloadKey]);

  async function act(fn: () => Promise<unknown>, ok?: string) {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      await run(fn);
      await load();
      onChanged();
      if (ok) setMsg(ok);
    } catch (e) {
      if (!isCancelled(e)) setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const verified = emails.filter((e) => e.status === "verified");
  return (
    <div className="card">
      {dialog}
      <h2 className="acct-card-title">알림 이메일</h2>
      <p className="muted">결재 요청 같은 알림이 확인된 주소 전부로 갑니다. 최대 {LIMITS.maxNotifyEmails}개. 추가·삭제할 때는 비밀번호를 다시 입력합니다.</p>
      {emails.length === 0 && <p className="warn">등록된 알림 이메일이 없습니다. 이 계정으로 오는 알림을 아무도 받지 못합니다.</p>}
      {emails.map((e) => (
        <div className="email-row" key={e.emailId}>
          <span className="addr">{e.email}</span>
          {e.loginMail && <span className="badge">로그인 메일</span>}
          {e.status === "verified" ? <span className="badge ok">확인됨</span> : <span className="badge warn">확인 전</span>}
          {e.status === "pending" && (
            <>
              <InlineField
                narrow
                className="email-row-code"
                action={
                  <>
                    <button className="btn primary" disabled={busy || (codes[e.emailId] ?? "").trim().length !== 6} onClick={() => void act(() => call("verifyNotifyEmail", { emailId: e.emailId, code: codes[e.emailId] }), "확인되었습니다.")}>
                      확인
                    </button>
                    <button className="btn ghost" disabled={busy} onClick={() => void act(() => call("addNotifyEmail", { email: e.email }), "코드를 다시 보냈습니다.")}>
                      코드 다시 받기
                    </button>
                  </>
                }
              >
                <input className="code-input ui-input" inputMode="numeric" maxLength={6} placeholder="코드" value={codes[e.emailId] ?? ""} onChange={(x) => setCodes({ ...codes, [e.emailId]: x.target.value })} />
              </InlineField>
            </>
          )}
          <button
            className="btn ghost"
            disabled={busy}
            onClick={() => {
              const last = e.status === "verified" && verified.length === 1;
              const base = last ? "마지막 확인된 주소입니다. 지우면 이 계정으로 오는 알림을 아무도 받지 못하게 됩니다. 지울까요?" : `${e.email} 주소를 지울까요?`;
              const q = e.loginMail ? `${base}\n(로그인 메일은 로그인 아이디로 계속 쓰이고, 알림 목록에 자동으로 다시 들어오지 않습니다.)` : base;
              if (window.confirm(q)) void act(() => call("removeNotifyEmail", { emailId: e.emailId }), "지웠습니다.");
            }}
          >
            삭제
          </button>
        </div>
      ))}
      {emails.length < LIMITS.maxNotifyEmails && (
        <form
          className="acct-inline-form"
          onSubmit={(ev) => {
            ev.preventDefault();
            void act(async () => {
              await call("addNotifyEmail", { email: newEmail });
              setNewEmail("");
            }, "확인 코드를 보냈습니다. 메일의 6자리 코드를 넣어 주세요.");
          }}
        >
          <InlineField action={<button className="btn" disabled={busy || !newEmail.trim()}>추가</button>}>
            <input type="email" inputMode="email" autoCapitalize="none" placeholder="새 알림 이메일" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} className="ui-input" />
          </InlineField>
        </form>
      )}
      {msg && <p className="ok">{msg}</p>}
      <ErrorLine msg={err} />
      {verified.length > 0 && (
        <button className="btn ghost" disabled={busy} onClick={() => void act(() => call("sendTestNotification"), "시험 메일을 보냈습니다. 몇 분 안에 도착합니다.")}>
          시험 메일 보내기
        </button>
      )}
    </div>
  );
}

function ChangePassword({ loginId }: { loginId: string | null }) {
  const nav = useNavigate();
  const { account, finishLogin, rememberCtx, recheck } = useSession();
  const { run, dialog } = useReauth();
  const [open, setOpen] = useState(false);
  const typed = useRef("");
  // 9.10.2 D7: recovery secret + markers before the start; the new uid login and the remember carry-over after.
  async function start(requestId: string, newPassword: string) {
    typed.current = newPassword;
    const uid = staffAuth().currentUser?.uid ?? "";
    return startD7Change({
      uid, accountId: account?.accountId ?? "", requestId, loginId, recheck,
      send: (recoveryHash) => run(() => call<FlowResult>("changePassword", { requestId, newPassword, recoveryHash })),
    });
  }
  async function done() {
    const m = readD7();
    const r = m ? await completeD7(m, typed.current, { finishLogin, rememberCtx }) : (await staffSignOutIf([currentLineage()]), "login" as const);
    typed.current = "";
    if (r === "in") nav(PATHS.approverQueue, { replace: true, state: { notice: "비밀번호를 바꿨습니다." } });
    else nav(PATHS.login, { replace: true, state: { notice: passwordChangedNotice } });
  }
  return (
    <div className="card">
      {dialog}
      <h2 className="acct-card-title">비밀번호 변경</h2>
      <p className="muted">바꾸면 다른 기기의 로그인도 모두 끝납니다. 이 기기는 새 비밀번호로 계속 로그인됩니다.</p>
      {!open ? (
        <button className="btn" onClick={() => setOpen(true)}>비밀번호 바꾸기</button>
      ) : (
        <NewPasswordFlow
          start={start}
          submitLabel="비밀번호 바꾸기"
          persistKey="change"
          bare
          scope={staffAuth().currentUser?.uid ?? "none"}
          onDone={() => void done()}
        />
      )}
    </div>
  );
}

/**
 * 9.13 새 로그인 메일 확인: code to the current login id; on success it becomes the "로그인 메일" notify entry.
 * Needs a recent password (and TOTP for admins); only the holder can do it.
 */
function LoginMailCheck({ me, prompt, onDone, onLater }: { me: MeInfo; prompt: boolean; onDone: () => void; onLater: () => void }) {
  const { run, dialog } = useReauth();
  const [checkId, setCheckId] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  async function start() {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const r = await run(() => call<{ checkId: string; email: string; minutes: number }>("startLoginEmailCheck"));
      setCheckId(r.checkId);
      setCode("");
      setMsg(`${r.email}로 6자리 코드를 보냈습니다. ${r.minutes}분 안에 넣어 주세요.`);
    } catch (e) {
      if (!isCancelled(e)) setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  async function verify(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await run(() => call("verifyLoginEmailCheck", { checkId, code: code.trim() }));
      setCheckId(null);
      // The card unmounts once getMyAccount reports loginMailVerified, so MePage shows the confirmation.
      onDone();
    } catch (ex) {
      if (!isCancelled(ex)) setErr(messageOf(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`card ${prompt ? "acct-prompt" : ""}`}>
      {dialog}
      <h2 className="acct-card-title">{prompt ? "새 로그인 메일을 확인해 주세요" : "로그인 메일 확인"}</h2>
      <p>
        로그인 아이디 <code>{me.loginId}</code>는 아직 확인되지 않았습니다. 확인 코드로 확인하면 이 주소로도 알림과 비밀번호 재설정 링크를 받을 수 있습니다.
      </p>
      <p className="muted">확인하기 전에는 다른 확인된 알림 이메일로 알림이 갑니다. 알림 이메일이 이미 5개면 하나를 지운 뒤 해 주세요.</p>
      {!checkId ? (
        <div className="row">
          <button className="btn primary" disabled={busy} onClick={() => void start()}>
            확인 코드 받기
          </button>
          {prompt && (
            <button className="btn ghost" onClick={onLater}>
              나중에
            </button>
          )}
        </div>
      ) : (
        <form onSubmit={verify}>
          <InlineField
            narrow
            action={
              <>
                <button className="btn primary" disabled={busy || code.trim().length !== 6}>
                  확인
                </button>
                <button type="button" className="btn ghost" disabled={busy} onClick={() => void start()}>
                  코드 다시 받기
                </button>
              </>
            }
          >
            <input className="code-input ui-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="6자리 코드" value={code} onChange={(e) => setCode(e.target.value)} />
          </InlineField>
        </form>
      )}
      {msg && <p className="ok">{msg}</p>}
      <ErrorLine msg={err} />
    </div>
  );
}

export function MePage() {
  const { account, user } = useSession();
  const nav = useNavigate();
  const loc = useLocation() as { state?: { loginMailPrompt?: boolean; from?: string; returnToApproval?: string; showSignatures?: boolean; registerForApproval?: unknown } };
  const signatureSection = useRef<HTMLDivElement>(null);
  const [me, setMe] = useState<MeInfo | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [loginMailDone, setLoginMailDone] = useState(false);
  const loadMe = () => call<MeInfo>("getMyAccount").then(setMe).catch(() => undefined);
  useEffect(() => {
    void loadMe();
  }, []);
  const prompt = !!loc.state?.loginMailPrompt;
  const canUseSignature = account?.status === "active" && (account.accountType === "dept" || account.accountType === "chair");
  const approvalPath = loc.state?.returnToApproval;
  const target = approvalReturnTarget(loc.state?.registerForApproval);
  const registerForApproval = target && target.accountId === account?.accountId && target.holderRound === account.holderRound
    ? target : null;
  useEffect(() => {
    if (loc.state?.showSignatures && canUseSignature) signatureSection.current?.scrollIntoView();
  }, [loc.state?.showSignatures, canUseSignature]);
  return (
    <StaffLayout>
      <main className="page narrow">
        <PageTitle>내 정보</PageTitle>
        <div className="stack">
        {approvalPath && /^\/app\/claims\/[A-Za-z0-9_-]+$/.test(approvalPath) && <LinkButton variant="secondary" to={approvalPath}>청구서로 돌아가기</LinkButton>}
        {me && me.loginId && !me.loginMailVerified && (me.loginMailPrompt || !prompt) && (
          <LoginMailCheck
            me={me}
            prompt={prompt && !!me.loginMailPrompt}
            onDone={() => {
              setLoginMailDone(true);
              void loadMe();
              setReloadKey((k) => k + 1);
            }}
            onLater={() => nav(loc.state?.from ?? PATHS.approverQueue, { replace: true })}
          />
        )}
        {loginMailDone && me?.loginMailVerified && (
          <div className="card">
            <p className="ok" style={{ marginTop: 0 }}>확인되었습니다. 로그인 메일로도 알림을 받습니다.</p>
            {prompt && (
              <div className="row">
                <button className="btn primary" onClick={() => nav(loc.state?.from ?? PATHS.approverQueue, { replace: true })}>
                  계속
                </button>
              </div>
            )}
          </div>
        )}
        <Profile key={account?.accountId} me={me} />
        <LoginAlias reloadKey={reloadKey} />
        <NotifyEmails reloadKey={reloadKey} onChanged={() => void loadMe()} />
        {canUseSignature && <div ref={signatureSection}><SignatureLibraryPanel key={user?.uid} registerForApproval={!!registerForApproval}
          onReturnToApproval={registerForApproval ? () => nav(PATHS.approverClaim(registerForApproval.claimId), {
            replace: true, state: { resumeSignatureApproval: registerForApproval },
          }) : undefined} /></div>}
        <RememberedDevicesCard />
        <ChangePassword loginId={me?.loginId ?? null} />
        </div>
      </main>
    </StaffLayout>
  );
}
