// /admin/accounts: 계정 관리 (8.2). List + detail side by side on desktop, detail replaces list on phones.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { call } from "../../lib/api";
import { errorText } from "../../lib/errors";
import { StaffLayout } from "../../components/StaffLayout";
import { ErrorLine, Modal, isCancelled, useReauth } from "./components";
import { ACCOUNT_TYPE_TEXT, STATUS_BADGE, STATUS_TEXT, fmtTime, messageOf, newRequestId } from "./flows";
import { accountSelection, mergeResetResults, resumableReset, type ResetRow } from "./accountBulk";
import { parseLoginIdCsv } from "./loginIdCsv";
import { Button, Field, FilterGrid, Menu, Notice } from "../../ui";
import { useSession } from "../../lib/session";
import { EndSessionsModal } from "./EndSessionsModal";

interface AccountRow {
  accountId: string;
  accountType: "admin" | "finance" | "chair" | "dept";
  scopeCode: string | null;
  label: string;
  status: string;
  holderRound: number;
  holderName: string | null;
  holderPhone: string | null;
  openAssignments: number;
  resettingFor: string | null;
  hasLogin: boolean;
  /** 9.10.2 D6: the linked login uid (expectAuthUid of [모든 기기 로그아웃]); null when unlinked. */
  authUid?: string | null;
  lastLoginAt: number | null;
  verifiedEmails?: number;
  loginId: string | null;
  loginIdVersion: number;
  loginIdTemporary: boolean;
  /** 9.14.7 로그인용 개인 이메일 (null when none). */
  loginAlias?: { email: string; setAt: number | null } | null;
  handover: { valid: boolean; kind: "org_mailbox" | "personal"; loginId: string; holderRound: number; loginIdVersion: number; confirmedBy: string | null; confirmedAt: number | null } | null;
  /** 9.14.2: the linked login has an admin-set password ("must_change" / "expired"), from adminListAccounts. */
  passwordGate?: "ok" | "must_change" | "expired";
  adminSetPassword?: boolean;
  mustChangeUntil?: number | null;
}

const HANDOVER_KIND_TEXT: Record<string, string> = { org_mailbox: "교회 직책 메일함 인계", personal: "새 담당자 개인 주소" };

type BulkRowResult = { accountId: string; result: "changed" | "unchanged" | "error"; reason?: string; loginId?: string; handover?: string | null };

interface Detail {
  account: AccountRow;
  holders: { round: number; holderName: string | null; approvedBy: { accountId: string; holderName: string | null } | null; method: string | null; activatedAt: number | null; endedAt: number | null }[];
  emails: { emailId: string; email: string; status: string; loginMail?: boolean }[];
  requests: { requestId: string; kind: string; source: string; status: string; createdAt: number | null; applicantName: string | null }[];
  redirectTargetOf: { code: string; name: string }[];
}

/** adminSetPasswords (9.14.2) per-account result. transferCode is shown once. */
interface SetPwRow {
  accountId: string;
  outcome: "success" | "skipped" | "failed";
  reason?: string;
  transferCode?: string;
}
interface SetPwResponse {
  results: SetPwRow[];
  mustChange: boolean;
  mustChangeUntil: number | null;
  repeated: boolean;
}

/** Bulk / single-account actions of the list (9.14.2, 9.14.3). */
type BulkKind = "setPw" | "setDefault" | "reset";
const MAX_BULK_ACCOUNTS = 50;

type Action = null | { kind: "quarantine" | "suspend" | "removeEmail" | "removeAlias" | "resetLink" | "create" | "loginId" | "handover"; emailId?: string };

const canSetPassword = (r: Pick<AccountRow, "status" | "accountType">) => r.status === "active" && r.accountType !== "admin";

/** `err` is rendered inside the form so a failed call is visible in the modal (the page-level ErrorLine sits under the overlay). */
function ReasonForm({ label, busy, danger, err, locked, blocked, onSubmit, onCancel, children }: { label: string; busy: boolean; danger?: boolean; err?: string | null; locked?: boolean; blocked?: boolean; onSubmit: (reason: string) => void; onCancel: () => void; children?: ReactNode }) {
  const [reason, setReason] = useState("");
  return (
    <>
      {children}
      <Field label="사유 (5자 이상, 기록에 남습니다)">
        <textarea rows={3} maxLength={200} disabled={busy || locked} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      {err !== undefined && <ErrorLine msg={err} />}
      <div className="row">
        <button className={`btn ${danger ? "danger" : "primary"}`} disabled={busy || blocked || reason.trim().length < 5} onClick={() => onSubmit(reason)}>
          {label}
        </button>
        <button className="btn" disabled={busy} onClick={onCancel}>취소</button>
      </div>
    </>
  );
}

const OUTCOME_TEXT: Record<string, { text: string; tone: string }> = {
  success: { text: "성공", tone: "ok" },
  reset: { text: "초기화함", tone: "ok" },
  skipped: { text: "건너뜀", tone: "warn" },
  failed: { text: "실패", tone: "danger" },
};

function OutcomeCell({ outcome, reason }: { outcome: string; reason?: string }) {
  const o = OUTCOME_TEXT[outcome] ?? { text: outcome, tone: "" };
  return (
    <>
      <span className={`badge ${o.tone}`}>{o.text}</span>
      {reason && <div className="muted">{errorText(reason)}</div>}
    </>
  );
}

/** 9.14.2 결과 표: transfer codes are shown only in this response; closing the table loses them. */
function PasswordResults({ res, mode, label, onClose }: { res: SetPwResponse; mode: "custom" | "default"; label: (id: string) => string; onClose: () => void }) {
  const codes = res.results.some((r) => r.transferCode);
  return (
    <div className="card stack">
      <h3 className="card-title">{mode === "default" ? "기본 비밀번호로 변경 결과" : "비밀번호 변경 결과"}</h3>
      {codes && (
        <Notice tone="warn">
          <b>지금 전달하세요, 다시 볼 수 없습니다.</b> 비밀번호와 전달 코드를 담당자에게 직접(대면·전화) 알려 주세요. 담당자는 처음 로그인할 때 이 코드나 개인 이메일 코드로 본인을 확인하고 새 비밀번호를 정합니다
          {res.mustChangeUntil ? ` (${fmtTime(res.mustChangeUntil)}까지)` : ""}.
        </Notice>
      )}
      {res.repeated && <Notice tone="info">이미 처리한 요청입니다. 다시 바꾸지 않았고 전달 코드도 다시 보여 주지 않습니다.</Notice>}
      {!res.mustChange && <p className="muted">개발 서버 설정으로 비밀번호 변경 강제와 전달 코드가 꺼져 있습니다.</p>}
      <div className="ui-table-scroll table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>계정</th>
              <th>결과</th>
              <th>전달 코드</th>
            </tr>
          </thead>
          <tbody>
            {res.results.map((r) => (
              <tr key={r.accountId}>
                <td>
                  {label(r.accountId)}
                  <div className="muted">{r.accountId}</div>
                </td>
                <td>
                  <OutcomeCell outcome={r.outcome} reason={r.reason} />
                </td>
                <td>{r.transferCode ? <code className="acct-transfer-code">{r.transferCode.replace(/^(\d{4})(\d{4})$/, "$1 $2")}</code> : "-"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {res.results.some((r) => r.outcome === "failed") && <p className="muted">실패한 계정은 그 계정만 골라 다시 해 주세요(새 요청).</p>}
      <div className="row">
        <Button onClick={onClose}>{codes ? "전달했습니다 (닫기)" : "닫기"}</Button>
      </div>
    </div>
  );
}

function ResetResults({ results, label, onClose, onContinue, busy }: { results: ResetRow[]; label: (id: string) => string; onClose: () => void; onContinue?: () => void; busy?: boolean }) {
  return (
    <div className="card stack">
      <h3 className="card-title">초기화 결과</h3>
      <div className="ui-table-scroll table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>계정</th>
              <th>결과</th>
              <th className="num">남은 청구</th>
            </tr>
          </thead>
          <tbody>
            {results.map((r) => (
              <tr key={r.accountId}>
                <td>
                  {label(r.accountId)}
                  <div className="muted">{r.accountId}</div>
                </td>
                <td>
                  <OutcomeCell outcome={r.outcome} reason={r.reason} />
                </td>
                <td className="num">{r.openAssignments ?? "-"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted">처리 안 된 청구는 계정에 그대로 남고, 새 담당자가 등록하면 이어서 처리합니다.</p>
      <div className="row">
        {onContinue && <Button variant="primary" busy={busy} onClick={onContinue}>중단된 초기화 이어서 하기</Button>}
        <Button disabled={busy} onClick={onClose}>닫기</Button>
      </div>
    </div>
  );
}

/** Two password inputs (9.14.2 [비밀번호 변경]: 새 비밀번호를 두 번 입력). */
function TwicePassword({ label, hint, busy, submitLabel, minOnly, onSubmit, onCancel, err }: { label: string; hint: ReactNode; busy: boolean; submitLabel: string; minOnly?: boolean; onSubmit: (pw: string) => void; onCancel: () => void; err: string | null }) {
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [local, setLocal] = useState<string | null>(null);
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (pw.length < 6) return setLocal("비밀번호는 6자 이상이어야 합니다.");
        if (pw !== pw2) return setLocal("두 비밀번호가 서로 다릅니다.");
        setLocal(null);
        onSubmit(pw);
      }}
    >
      <Field label={label} hint={hint}>
        <input id="acct-pw1" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
      </Field>
      <Field label="한 번 더">
        <input id="acct-pw2" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
      </Field>
      {minOnly && <p className="muted">기본 비밀번호는 6자 이상만 확인합니다.</p>}
      <ErrorLine msg={local ?? err} />
      <div className="row">
        <button type="submit" className="btn primary" disabled={busy || !pw || !pw2}>
          {submitLabel}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>
          취소
        </button>
      </div>
    </form>
  );
}

/** [계정 관리 → 기본 비밀번호] (9.14.2): masked; [보기] shows it for 30 seconds; [변경] adds a new secret version. */
function DefaultPasswordPanel() {
  const { run, dialog } = useReauth();
  const [value, setValue] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const timer = useRef<number | null>(null);

  const hide = () => {
    setValue(null);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => hide, []);

  async function show() {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const r = await run(() => call<{ value: string; version: number }>("adminGetDefaultPassword"));
      setValue(r.value);
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(hide, 30_000);
    } catch (e) {
      if (!isCancelled(e)) setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function change(v: string) {
    setBusy(true);
    setErr(null);
    try {
      await run(() => call<{ version: number }>("adminSetDefaultPassword", { value: v }));
      hide();
      setChanging(false);
      setMsg("기본 비밀번호를 바꿨습니다. 이미 정해 준 비밀번호는 그대로입니다.");
    } catch (e) {
      if (!isCancelled(e)) setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card stack">
      <h3 className="card-title">기본 비밀번호</h3>
      <div className="row">
        <code className="acct-default-pw" aria-live="polite">{value ?? "••••••"}</code>
        {value ? (
          <button className="btn" onClick={hide}>가리기</button>
        ) : (
          <button className="btn" disabled={busy} onClick={() => void show()}>보기</button>
        )}
        <button className="btn" disabled={busy} onClick={() => { setChanging(true); setMsg(null); setErr(null); }}>변경</button>
      </div>
      <p className="muted">[기본 비밀번호로 변경]에 쓰는 값입니다. [보기]는 30초 뒤 다시 가려집니다.</p>
      {msg && <p className="ok">{msg}</p>}
      {!changing && <ErrorLine msg={err} />}
      {changing && (
        <Modal title="기본 비밀번호 변경" onClose={() => setChanging(false)} busy={busy}>
          <TwicePassword label="새 기본 비밀번호" hint="6자 이상" minOnly busy={busy} submitLabel="변경" err={err} onSubmit={(v) => void change(v)} onCancel={() => setChanging(false)} />
        </Modal>
      )}
      {dialog}
    </div>
  );
}

function AccountDetail({ accountId, row, onBack, onChanged, onBulk }: { accountId: string; row?: AccountRow; onBack: () => void; onChanged: () => void; onBulk: (kind: BulkKind, ids: string[]) => void }) {
  const { run, dialog } = useReauth();
  const [d, setD] = useState<Detail | null>(null);
  const [action, setAction] = useState<Action>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [linkMethod, setLinkMethod] = useState("");
  const [linkEmail, setLinkEmail] = useState("");
  const [recovery, setRecovery] = useState("");
  const [newLoginId, setNewLoginId] = useState("");
  const [handoverKind, setHandoverKind] = useState<"org_mailbox" | "personal">("org_mailbox");
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const focusedAccount = useRef<string | null>(null);

  useEffect(() => {
    if (d?.account.accountId === accountId && focusedAccount.current !== accountId) {
      focusedAccount.current = accountId;
      detailHeading.current?.focus();
    }
  }, [accountId, d]);

  const load = () =>
    call<Detail>("adminGetAccount", { accountId })
      .then((x) => {
        setD(x);
        setLinkEmail(x.emails.find((e) => e.status === "verified")?.emailId ?? "");
      })
      .catch((e) => setErr(messageOf(e)));
  useEffect(() => {
    setD(null);
    setMsg(null);
    setErr(null);
    void load();
  }, [accountId]);

  async function act<T>(fn: () => Promise<T>, ok: string | ((r: T) => string | null)) {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const r = await run(fn);
      setMsg(typeof ok === "string" ? ok : ok(r));
      setAction(null);
      await load();
      onChanged();
    } catch (e) {
      if (!isCancelled(e)) setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const backButton = <button className="btn ghost acct-detail-back only-narrow" onClick={onBack}>← 목록</button>;
  if (!d) return (
    <div className="stack">
      {backButton}
      <div className="card">{err ? <ErrorLine msg={err} /> : <span role="status">불러오는 중…</span>}</div>
    </div>
  );
  const a = d.account;
  const canSuspend = (a.accountType === "finance" || a.accountType === "admin") && ["active", "unregistered", "pending_approval"].includes(a.status);
  const verifiedEmails = d.emails.filter((e) => e.status === "verified");

  return (
    <div className="stack">
      {backButton}
      <div className="card">
        <div className="row">
          <h2 ref={detailHeading} tabIndex={-1} style={{ margin: 0 }}>{a.label}</h2>
          <span className={`badge ${STATUS_BADGE[a.status] ?? ""}`}>{STATUS_TEXT[a.status] ?? a.status}</span>
          {a.resettingFor === "quarantine" && <span className="badge danger">격리됨</span>}
        </div>
        <dl className="kv" style={{ marginTop: "0.75rem" }}>
          <dt>계정 코드</dt>
          <dd>
            <code>{a.accountId}</code>
          </dd>
          <dt>로그인 아이디</dt>
          <dd>
            <code>{a.loginId ?? "-"}</code> {a.loginIdTemporary && <span className="badge warn">임시</span>}
            <div className="muted">아이디 버전 {a.loginIdVersion}</div>
          </dd>
          <dt>로그인용 개인 이메일</dt>
          <dd>{a.loginAlias ? <code>{a.loginAlias.email}</code> : "-"}</dd>
          <dt>메일함 인계</dt>
          <dd>
            {a.handover?.valid ? (
              <>
                <span className="badge ok">확인됨</span> {HANDOVER_KIND_TEXT[a.handover.kind]} ({a.handover.confirmedBy ?? "-"}, {fmtTime(a.handover.confirmedAt)})
              </>
            ) : (
              <span className="warn">{a.handover ? "이전 확인은 무효 (아이디·회차가 바뀜)" : "확인 안 됨"}</span>
            )}
          </dd>
          <dt>종류</dt>
          <dd>
            {ACCOUNT_TYPE_TEXT[a.accountType]} {a.scopeCode ? `(${a.scopeCode})` : ""}
          </dd>
          <dt>담당자</dt>
          <dd>
            {a.holderName ?? "-"} {a.holderPhone ? `· ${a.holderPhone}` : ""} (담당 회차 {a.holderRound})
          </dd>
          <dt>처리할 청구</dt>
          <dd>{a.openAssignments}건</dd>
          <dt>마지막 로그인</dt>
          <dd>{fmtTime(a.lastLoginAt)}</dd>
          {row?.passwordGate && row.passwordGate !== "ok" && (
            <>
              <dt>비밀번호</dt>
              <dd className="warn">
                {row.passwordGate === "expired" ? "관리자가 정한 비밀번호의 기한이 지났습니다. 다시 정해 주세요." : `관리자가 정한 비밀번호 · 담당자 변경 대기 (${fmtTime(row.mustChangeUntil)}까지)`}
              </dd>
            </>
          )}
          {a.status === "active" && !a.hasLogin && (
            <>
              <dt>로그인</dt>
              <dd className="warn">연결된 로그인이 없습니다. [비밀번호 변경]으로 다시 정해 주세요.</dd>
            </>
          )}
          {d.redirectTargetOf.length > 0 && (
            <>
              <dt>리다이렉트</dt>
              <dd className="warn">{d.redirectTargetOf.map((x) => x.name).join(", ")}의 승인 요청을 대신 받는 중 (리셋 불가)</dd>
            </>
          )}
        </dl>
      </div>

      {msg && <p className="ok">{msg}</p>}
      <ErrorLine msg={err} />

      <div className="card">
        <h3 className="card-title">관리 작업</h3>
        <div className="row">
          {canSetPassword(a) && (
            <>
              <button className="btn" disabled={busy} onClick={() => onBulk("setPw", [accountId])}>
                비밀번호 변경
              </button>
              <button className="btn" disabled={busy} onClick={() => onBulk("setDefault", [accountId])}>
                기본 비밀번호로 변경
              </button>
            </>
          )}
          {a.status !== "closed" && (
            <button className="btn" disabled={busy} onClick={() => onBulk("reset", [accountId])}>
              {a.status === "resetting" && a.resettingFor !== "quarantine" ? "초기화 이어서 하기" : "초기화"}
            </button>
          )}
          {a.loginAlias && (
            <button className="btn" disabled={busy} onClick={() => setAction({ kind: "removeAlias" })}>
              로그인용 개인 이메일 지우기
            </button>
          )}
          {a.status === "active" && (
            <button className="btn" disabled={busy} onClick={() => setAction({ kind: "resetLink" })}>
              비밀번호 재설정 링크
            </button>
          )}
          {canSuspend && (
            <button className="btn" disabled={busy} onClick={() => setAction({ kind: "suspend" })}>
              정지
            </button>
          )}
          {a.status === "disabled" && (
            <button className="btn" disabled={busy} onClick={() => void act(() => call("adminReactivateAccount", { accountId }), "승인 대기로 바꿨습니다. [등록 승인]에서 본인 확인 후 승인하면 등록 링크가 갑니다.")}>
              정지 해제
            </button>
          )}
          {a.status !== "closed" && a.status !== "resetting" && (
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                setNewLoginId("");
                setAction({ kind: "loginId" });
              }}
            >
              로그인 아이디 변경
            </button>
          )}
          {a.status !== "closed" && a.status !== "resetting" && !a.loginIdTemporary && (
            <button className="btn" disabled={busy} onClick={() => setAction({ kind: "handover" })}>
              메일함 인계 확인
            </button>
          )}
          {a.status !== "closed" && a.status !== "resetting" && (
            <button className="btn danger" disabled={busy} onClick={() => setAction({ kind: "quarantine" })}>
              긴급 격리
            </button>
          )}
        </div>
      </div>

      <div className="card">
        <h3 className="card-title">알림 이메일</h3>
        {d.emails.length === 0 && <p className="muted">없음</p>}
        {d.emails.map((e) => (
          <div key={e.emailId} className="email-row">
            <span className="addr">{e.email}</span>
            {e.loginMail && <span className="badge">로그인 메일</span>}
            <span className={`badge ${e.status === "verified" ? "ok" : "warn"}`}>{e.status === "verified" ? "확인됨" : "확인 전"}</span>
            <button className="btn ghost" disabled={busy} onClick={() => setAction({ kind: "removeEmail", emailId: e.emailId })}>
              삭제
            </button>
          </div>
        ))}
        <p className="muted">관리자는 남의 계정에 주소를 등록할 수 없습니다. 삭제만 할 수 있습니다.</p>
      </div>

      <div className="card">
        <h3 className="card-title">담당 회차 이력</h3>
        <div className="ui-table-scroll table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>회차</th>
                <th>담당자</th>
                <th>승인</th>
                <th>시작</th>
                <th>종료</th>
              </tr>
            </thead>
            <tbody>
              {d.holders.map((h) => (
                <tr key={h.round}>
                  <td>{h.round}</td>
                  <td>{h.holderName ?? "-"}</td>
                  <td>
                    {h.approvedBy ? `${h.approvedBy.accountId}${h.approvedBy.holderName ? ` (${h.approvedBy.holderName})` : ""}` : "-"}
                    {h.method ? <div className="muted">{h.method}</div> : null}
                  </td>
                  <td>{fmtTime(h.activatedAt)}</td>
                  <td>{fmtTime(h.endedAt)}</td>
                </tr>
              ))}
              {d.holders.length === 0 && (
                <tr>
                  <td colSpan={5} className="muted">
                    기록 없음
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {action?.kind === "loginId" && (
        <Modal title="로그인 아이디 변경" onClose={() => setAction(null)} busy={busy}>
          <ReasonForm
            label="변경"
            busy={busy}
            blocked={!newLoginId.trim()}
            err={err}
            onCancel={() => setAction(null)}
            onSubmit={(reason) =>
              void act(
                () => call<{ result: string; cancelledRequest?: string | null }>("adminChangeLoginId", { accountId, newLoginId: newLoginId.trim(), reason }),
                (r) =>
                  r.result === "unchanged"
                    ? "이미 그 로그인 아이디입니다."
                    : `로그인 아이디를 바꿨습니다.${r.cancelledRequest ? " 진행 중이던 등록 신청이 취소되어 미등록으로 돌아갔습니다." : ""} 운영에서는 메일함 인계를 다시 확인해야 등록 코드가 나갑니다.`,
              )
            }
          >
            <p>
              지금 로그인 아이디: <code>{a.loginId ?? "-"}</code>
            </p>
            <div className="field">
              <label htmlFor="acct-new-login">새 로그인 아이디 (그 직책의 실제 메일 주소)</label>
              <input id="acct-new-login" disabled={busy} inputMode="email" autoCapitalize="none" value={newLoginId} onChange={(e) => setNewLoginId(e.target.value)} placeholder="예: newlife@kepc.org" />
            </div>
            <p className="muted">
              계정 코드·비밀번호·로그인 상태는 그대로입니다. 이전 아이디로는 바로 로그인할 수 없습니다. 이전 로그인 메일의 알림 항목, 대기 메일, 재설정 링크, 확인 코드가 무효가 되고, 그 메일로 낸 등록 신청(승인 대기·링크 미사용)은 취소됩니다. 새 주소는 담당자가 다음 로그인 때 코드로 확인합니다.
            </p>
          </ReasonForm>
        </Modal>
      )}
      {action?.kind === "handover" && (
        <Modal title="메일함 인계 확인" onClose={() => setAction(null)} busy={busy}>
          <p>
            로그인 아이디 <code>{a.loginId}</code> (버전 {a.loginIdVersion}) · 담당 회차 {a.holderRound}
          </p>
          <div className="field">
            <label htmlFor="acct-handover-kind">확인한 내용</label>
            <select id="acct-handover-kind" disabled={busy} value={handoverKind} onChange={(e) => setHandoverKind(e.target.value as "org_mailbox" | "personal")}>
              <option value="org_mailbox">교회 직책 메일함: 전임자의 접근·위임·자동 전달을 회수하고 새 담당자에게 넘겼습니다</option>
              <option value="personal">개인 주소: 새 담당자의 주소로 로그인 아이디를 바꿨습니다</option>
            </select>
          </div>
          <p className="muted">이 확인은 지금의 로그인 아이디·버전·담당 회차에만 유효합니다. 아이디를 바꾸거나 초기화하면 다시 확인해야 합니다. 기록에 남습니다.</p>
          <ErrorLine msg={err} />
          <div className="row">
            <button
              className="btn primary"
              disabled={busy || !a.loginId}
              onClick={() =>
                void act(
                  () => call("adminConfirmMailboxHandover", { accountId, loginId: a.loginId, loginIdVersion: a.loginIdVersion, kind: handoverKind }),
                  "메일함 인계를 확인했습니다.",
                )
              }
            >
              확인 기록
            </button>
            <button className="btn" disabled={busy} onClick={() => setAction(null)}>
              취소
            </button>
          </div>
        </Modal>
      )}
      {action?.kind === "quarantine" && (
        <Modal title="긴급 격리" onClose={() => setAction(null)} busy={busy} destructive>
          <ReasonForm label="격리" danger busy={busy} err={err} onCancel={() => setAction(null)} onSubmit={(reason) => void act(() => call("adminQuarantineAccount", { accountId, reason }), "격리했습니다. 모든 로그인이 끝났습니다. 배정된 건은 재지정한 뒤 리셋해 주세요.")}>
            <p>잘못된 사람이 등록했거나 로그인이 의심될 때 씁니다. 처리할 청구가 있어도 바로 모든 로그인을 끊습니다.</p>
          </ReasonForm>
        </Modal>
      )}
      {action?.kind === "suspend" && (
        <Modal title="계정 정지" onClose={() => setAction(null)} busy={busy} destructive>
          <ReasonForm label="정지" danger busy={busy} err={err} onCancel={() => setAction(null)} onSubmit={(reason) => void act(() => call("adminSetAccountStatus", { accountId, status: "disabled", reason }), "정지했습니다.")} />
        </Modal>
      )}
      {action?.kind === "removeAlias" && a.loginAlias && (
        <Modal title="로그인용 개인 이메일 지우기" onClose={() => setAction(null)} busy={busy} destructive>
          <ReasonForm
            label="지우기"
            danger
            busy={busy}
            err={err}
            onCancel={() => setAction(null)}
            onSubmit={(reason) => void act(() => call("adminRemoveLoginAlias", { accountId, reason }), "지웠습니다. 그 주소로 안내 메일이 갑니다.")}
          >
            <p>
              <code>{a.loginAlias.email}</code>
            </p>
            <p className="muted">이 주소로는 다음 로그인부터 로그인·비밀번호 찾기를 할 수 없습니다. 이미 로그인한 세션은 그대로입니다.</p>
          </ReasonForm>
        </Modal>
      )}
      {action?.kind === "removeEmail" && (
        <Modal title="알림 이메일 삭제" onClose={() => setAction(null)} busy={busy} destructive>
          <ReasonForm
            label="삭제"
            danger
            busy={busy}
            err={err}
            onCancel={() => setAction(null)}
            onSubmit={(reason) => void act(() => call("adminRemoveNotifyEmail", { accountId, emailId: action.emailId, reason }), "삭제했습니다. 그 주소로 안내 메일이 갑니다.")}
          >
            <p>{d.emails.find((e) => e.emailId === action.emailId)?.email}</p>
          </ReasonForm>
        </Modal>
      )}
      {action?.kind === "resetLink" && (
        <Modal title="비밀번호 재설정 링크" onClose={() => setAction(null)} busy={busy}>
          <p className="muted">담당자 본인과 연락해 확인한 뒤 보냅니다. 링크는 1시간 유효하고 한 번만 쓸 수 있습니다.</p>
          <div className="field">
            <label>본인 확인 방법</label>
            <input value={linkMethod} onChange={(e) => setLinkMethod(e.target.value)} placeholder="예: 교회에 등록된 연락처로 전화" maxLength={100} />
          </div>
          {verifiedEmails.length ? (
            <div className="field">
              <label>보낼 알림 이메일</label>
              <select value={linkEmail} onChange={(e) => setLinkEmail(e.target.value)}>
                {verifiedEmails.map((e) => (
                  <option key={e.emailId} value={e.emailId}>
                    {e.email}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div className="field">
              <label>복구용 주소 (확인된 알림 이메일이 없음)</label>
              <input type="email" value={recovery} onChange={(e) => setRecovery(e.target.value)} />
              <span className="hint">이 주소로 코드가 먼저 갑니다. 알림 이메일로 저장되지 않습니다.</span>
            </div>
          )}
          <ErrorLine msg={err} />
          <div className="row">
            <button
              className="btn primary"
              disabled={busy || linkMethod.trim().length < 2 || (!verifiedEmails.length && !recovery)}
              onClick={() =>
                void act(
                  () => call("adminSendPasswordResetLink", { accountId, method: linkMethod, ...(verifiedEmails.length ? { emailId: linkEmail } : { recoveryEmail: recovery }) }),
                  verifiedEmails.length ? "재설정 링크를 보냈습니다." : "복구용 주소로 확인 코드를 보냈습니다.",
                )
              }
            >
              보내기
            </button>
            <button className="btn" disabled={busy} onClick={() => setAction(null)}>
              취소
            </button>
          </div>
        </Modal>
      )}
      {dialog}
    </div>
  );
}

function CreateAccountModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const { run, dialog } = useReauth();
  const [type, setType] = useState<"finance" | "admin">("finance");
  const [id, setId] = useState("finance-2");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <>
      <Modal title="재정부·관리자 계정 추가" onClose={onClose} busy={busy}>
        <div className="field">
          <label htmlFor="create-account-type">종류</label>
          <select
            id="create-account-type"
            disabled={busy}
            value={type}
            onChange={(e) => {
              const t = e.target.value as "finance" | "admin";
              setType(t);
              setId(`${t}-2`);
            }}
          >
            <option value="finance">재정부</option>
            <option value="admin">관리자</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="create-account-id">아이디</label>
          <input id="create-account-id" disabled={busy} value={id} onChange={(e) => setId(e.target.value)} autoCapitalize="none" />
          <span className="hint">{type}-2, {type}-3 … 형식. 미등록으로 만들어지고, 담당자의 등록 신청은 관리자가 승인합니다.</span>
        </div>
        <ErrorLine msg={err} />
        <div className="row">
          <button
            className="btn primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setErr(null);
              try {
                await run(() => call("adminCreateAccount", { accountType: type, accountId: id }));
                onCreated();
                onClose();
              } catch (e) {
                if (!isCancelled(e)) setErr(messageOf(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            만들기
          </button>
          <button className="btn" disabled={busy} onClick={onClose}>
            취소
          </button>
        </div>
      </Modal>
      {dialog}
    </>
  );
}

const BULK_RESULT_TEXT: Record<string, string> = { changed: "변경함", unchanged: "변경 없음", error: "실패" };

function LoginIdResults({ results }: { results: BulkRowResult[] }) {
  return (
    <div className="card">
      <h3 className="card-title">로그인 아이디 일괄 변경 결과</h3>
      <div className="ui-table-scroll table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>계정 코드</th>
              <th>로그인 아이디</th>
              <th>결과</th>
              <th>인계 확인</th>
            </tr>
          </thead>
          <tbody>
            {results.map((r, i) => (
              <tr key={`${r.accountId}-${i}`}>
                <td>{r.accountId}</td>
                <td>{r.loginId ?? "-"}</td>
                <td>
                  <span className={`badge ${r.result === "error" ? "danger" : r.result === "changed" ? "ok" : ""}`}>{BULK_RESULT_TEXT[r.result] ?? r.result}</span>
                  {r.result === "error" && r.reason && <div className="muted">{errorText(r.reason)}</div>}
                </td>
                <td>{r.handover === "confirmed" ? "기록함" : r.handover === "already" ? "이미 확인됨" : "-"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function BulkLoginIdModal({ onClose, onDone }: { onClose: () => void; onDone: (r: BulkRowResult[]) => void }) {
  const { run, dialog } = useReauth();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const parsed = parseLoginIdCsv(text);
  return (
    <>
      <Modal title="로그인 아이디 일괄 변경 (CSV)" onClose={onClose} busy={busy}>
        <p className="muted">
          한 줄에 <code>계정 코드,새 로그인 아이디[,인계]</code>. 인계 열에 <code>org_mailbox</code>(직책 메일함) 또는 <code>personal</code>(개인 주소)을 넣으면 바꾼 뒤의 아이디에 메일함 인계 확인을 함께 남깁니다. 줄마다 따로 처리하고 결과를 보여 줍니다. 두 계정의 아이디를 서로 맞바꾸는 줄은 거부되니 임시 아이디를 거쳐 두 번에 나눠 바꿔 주세요. 같은 파일을 다시 올리면 이미 바뀐 줄은 "변경 없음"입니다.
        </p>
        <div className="field">
          <label htmlFor="bulk-login-csv">CSV</label>
          <textarea id="bulk-login-csv" disabled={busy} rows={8} value={text} onChange={(e) => setText(e.target.value)} placeholder={"new-life-evangelism,newlife@kepc.org,org_mailbox\nfinance,finance@kepc.org"} />
          <input
            type="file"
            disabled={busy}
            accept=".csv,text/csv"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void f.text().then(setText);
            }}
          />
        </div>
        {parsed.errors.length > 0 && (
          <ul className="error">
            {parsed.errors.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        )}
        <ReasonForm
          label={`${parsed.rows.length}줄 처리`}
          busy={busy}
          blocked={parsed.rows.length === 0 || parsed.errors.length > 0}
          onCancel={onClose}
          onSubmit={async (reason) => {
            setBusy(true);
            setErr(null);
            try {
              const r = await run(() => call<{ results: BulkRowResult[] }>("adminBulkChangeLoginIds", { rows: parsed.rows, reason }));
              onDone(r.results);
            } catch (e) {
              if (!isCancelled(e)) setErr(messageOf(e));
            } finally {
              setBusy(false);
            }
          }}
        />
        <ErrorLine msg={err} />
      </Modal>
      {dialog}
    </>
  );
}

/** The bulk action modal: one requestId per opened modal (a retry after a cut connection reuses it, 9.14.10 H). */
function BulkActionModal({
  kind,
  ids,
  rows,
  onClose,
  onPasswords,
  onReset,
}: {
  kind: BulkKind;
  ids: string[];
  rows: AccountRow[];
  onClose: () => void;
  onPasswords: (r: SetPwResponse, mode: "custom" | "default") => void;
  onReset: (r: ResetRow[]) => void;
}) {
  const { run, dialog } = useReauth();
  const requestId = useRef(newRequestId());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [lastFinanceOk, setLastFinanceOk] = useState(false);
  const [partial, setPartial] = useState<ResetRow[] | null>(null);
  const resetReason = useRef<string | null>(null);
  const n = ids.length;
  const focusList = () => document.getElementById("account-list-heading");
  const one = n === 1 ? rows.find((r) => r.accountId === ids[0]) : undefined;
  const who = one ? `${one.label} 계정` : `선택한 ${n}개 계정`;
  const notTargets = kind === "reset" ? [] : ids.filter((id) => {
    const r = rows.find((x) => x.accountId === id);
    return !r || !canSetPassword(r);
  });

  // 9.14.10 C: resetting the last processable finance account needs an explicit confirmation.
  const sel = new Set(ids);
  const processableFinance = rows.filter((r) => r.accountType === "finance" && r.status === "active" && r.hasLogin && (r.passwordGate ?? "ok") === "ok");
  const lastFinance = kind === "reset" && processableFinance.some((r) => sel.has(r.accountId)) && processableFinance.every((r) => sel.has(r.accountId));

  async function go<T>(fn: () => Promise<T>, done: (r: T) => void) {
    setBusy(true);
    setErr(null);
    try {
      done(await run(fn));
    } catch (e) {
      if (!isCancelled(e)) setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  const setPw = (mode: "custom" | "default", password?: string) =>
    go(
      () => call<SetPwResponse>("adminSetPasswords", { accountIds: ids, mode, password, requestId: requestId.current }),
      (r) => onPasswords(r, mode),
    );

  const targets = (
    <section className="stack" aria-label="작업 대상">
      <h3>작업 대상 {n}개</h3>
      <ul className="acct-targets">
        {ids.map((id) => {
          const row = rows.find((candidate) => candidate.accountId === id);
          return <li key={id}>
            <strong>{row?.label ?? "계정 정보 없음"}</strong>
            <span>{id}{row ? ` · ${ACCOUNT_TYPE_TEXT[row.accountType]}` : ""}</span>
            {notTargets.includes(id) && <span className="muted">변경 대상 아님</span>}
          </li>;
        })}
      </ul>
    </section>
  );

  function reset(reason: string) {
    resetReason.current ??= reason.trim();
    const targetIds = partial ? partial.filter(resumableReset).map((row) => row.accountId) : ids;
    if (!targetIds.length) return;
    void go(
      () => call<{ results: ResetRow[] }>("resetAccounts", { accountIds: targetIds, reason: resetReason.current, requestId: requestId.current }),
      ({ results }) => {
        const next = partial ? mergeResetResults(partial, results) : results;
        if (next.some(resumableReset)) setPartial(next);
        else onReset(next);
      },
    );
  }

  const skipNote = notTargets.length > 0 && (
    <p className="muted">
      관리자 계정과 사용 중이 아닌 계정 {notTargets.length}개는 건너뜁니다.
    </p>
  );

  return (
    <>
      {kind === "setPw" && (
        <Modal title="비밀번호 변경" onClose={onClose} busy={busy} fallbackFocus={focusList}>
          {targets}
          <p>{who}에 같은 비밀번호를 정합니다. 지금 로그인은 모든 기기에서 바로 끝납니다.</p>
          {skipNote}
          <TwicePassword
            label="새 비밀번호"
            hint="6자 이상. 흔한 비밀번호는 쓸 수 없습니다. 담당자는 처음 로그인할 때 새 비밀번호로 바꿔야 합니다(7일 안)."
            busy={busy}
            submitLabel="변경"
            err={err}
            onSubmit={(pw) => void setPw("custom", pw)}
            onCancel={onClose}
          />
        </Modal>
      )}
      {kind === "setDefault" && (
        <Modal title="기본 비밀번호로 변경" onClose={onClose} busy={busy} fallbackFocus={focusList}>
          {targets}
          <p>{n === 1 ? `${who}의 비밀번호를 기본 비밀번호로 바꿉니다.` : `선택한 ${n}개 계정의 비밀번호를 기본 비밀번호로 바꿉니다.`}</p>
          {skipNote}
          <p className="muted">지금 로그인은 모든 기기에서 바로 끝납니다. 담당자는 처음 로그인할 때 새 비밀번호로 바꿔야 합니다(7일 안).</p>
          <ErrorLine msg={err} />
          <div className="row">
            <button className="btn primary" disabled={busy} onClick={() => void setPw("default")}>
              기본 비밀번호로 변경
            </button>
            <button className="btn" onClick={onClose} disabled={busy}>
              취소
            </button>
          </div>
        </Modal>
      )}
      {kind === "reset" && (
        <Modal title={n === 1 ? "계정 초기화" : `계정 ${n}개 초기화`}
          onClose={() => partial ? onReset(partial) : onClose()} busy={busy} destructive fallbackFocus={focusList}>
          {partial ? (
            <>
              <ErrorLine msg={err} />
              <ResetResults results={partial} label={(id) => rows.find((row) => row.accountId === id)?.label ?? id}
                onClose={() => onReset(partial)} onContinue={() => reset(resetReason.current ?? "")} busy={busy} />
            </>
          ) : (
            <ReasonForm label="초기화" danger busy={busy} blocked={lastFinance && !lastFinanceOk}
              err={err} locked={resetReason.current !== null} onCancel={onClose} onSubmit={reset}>
              {targets}
              <p>{who}를 초기화합니다. 지금 로그인과 개인 이메일 로그인이 바로 끝나고, 담당자 정보와 알림 이메일이 지워집니다. 새 담당자는 등록 신청부터 다시 합니다.</p>
              <p>진행 중 청구를 포함해 초기화 대상 결재자의 저장한 서명과 승인 당시 서명 이미지·이메일·전화번호가 삭제됩니다. 승인 이름과 일시는 남습니다.</p>
              <p className="muted">처리 안 된 청구는 계정에 그대로 남습니다. 제출된 청구와 결재 기록은 바뀌지 않습니다.</p>
              {lastFinance && (
                <Notice tone="warn">
                  마지막 재정부 계정입니다. 초기화하면 새 재정부가 등록할 때까지 재정부 단계 청구를 처리할 사람이 없습니다. 관리자에게 경보 메일이 갑니다.
                  <label className="row" style={{ gap: "0.4rem", marginTop: "0.5rem" }}>
                    <input type="checkbox" checked={lastFinanceOk} disabled={busy || resetReason.current !== null} onChange={(e) => setLastFinanceOk(e.target.checked)} />
                    알고 초기화합니다
                  </label>
                </Notice>
              )}
            </ReasonForm>
          )}
        </Modal>
      )}
      {dialog}
    </>
  );
}

export function AdminAccountsPage() {
  const [rows, setRows] = useState<AccountRow[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [type, setType] = useState("");
  const [status, setStatus] = useState("");
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [modal, setModal] = useState<null | "create" | "bulkLoginId">(null);
  const [bulk, setBulk] = useState<{ kind: BulkKind; ids: string[]; rows: AccountRow[] } | null>(null);
  const [pwResults, setPwResults] = useState<{ res: SetPwResponse; mode: "custom" | "default" } | null>(null);
  const [resetResults, setResetResults] = useState<ResetRow[] | null>(null);
  const [loginIdResults, setLoginIdResults] = useState<BulkRowResult[] | null>(null);
  const [detailKey, setDetailKey] = useState(0);
  // 9.10.2 D6: [모든 기기 로그아웃] (hidden while the remember switch is off; never the own account).
  const { account: me, rememberSwitch } = useSession();
  const [endSessions, setEndSessions] = useState<AccountRow | null>(null);

  const load = () =>
    call<{ accounts: AccountRow[] }>("adminListAccounts")
      .then((r) => setRows(r.accounts))
      .catch((e) => setErr(messageOf(e)));
  useEffect(() => {
    void load();
  }, []);

  const shown = useMemo(
    () =>
      (rows ?? []).filter(
        (r) =>
          (!type || r.accountType === type) &&
          (!status || r.status === status) &&
          (!q || `${r.accountId} ${r.loginId ?? ""} ${r.label} ${r.holderName ?? ""} ${r.scopeCode ?? ""}`.toLowerCase().includes(q.toLowerCase())),
      ),
    [rows, q, type, status],
  );
  const labelOf = (id: string) => rows?.find((r) => r.accountId === id)?.label ?? id;
  const { visible: visibleChecked, hiddenCount: hiddenChecked, allVisible: allShownChecked } = accountSelection(shown, checked);

  function backToAccounts() {
    const accountId = selected;
    setSelected(null);
    requestAnimationFrame(() => {
      const row = document.getElementById(`account-detail-${accountId}`);
      (row ?? document.getElementById("account-list-heading"))?.focus();
    });
  }

  function toggleAll(on: boolean) {
    const n = new Set(checked);
    for (const r of shown) {
      if (on) n.add(r.accountId);
      else n.delete(r.accountId);
    }
    setChecked(n);
  }

  function openBulk(kind: BulkKind, ids: string[]) {
    setMsg(null);
    setErr(null);
    if (ids.length > MAX_BULK_ACCOUNTS) return setErr(`한 번에 ${MAX_BULK_ACCOUNTS}개 계정까지 처리할 수 있습니다.`);
    setBulk({ kind, ids: [...ids], rows: [...(rows ?? [])] });
  }

  function afterBulk() {
    setBulk(null);
    setChecked(new Set());
    setDetailKey((k) => k + 1);
    void load();
  }

  async function bulkCreate() {
    setBusy(true);
    setErr(null);
    try {
      const r = await call<{ created: string[]; existing: string[]; conflicts: { accountId: string }[] }>("adminBulkCreateAccounts");
      setMsg(`새로 만든 계정 ${r.created.length}개, 이미 있던 계정 ${r.existing.length}개${r.conflicts.length ? `, 충돌 ${r.conflicts.map((c) => c.accountId).join(", ")}` : ""}`);
      await load();
    } catch (e) {
      setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <StaffLayout allow={["admin"]}>
      <main className="page">
        <div className="row page-head">
          <h1 id="account-list-heading" tabIndex={-1}>계정 관리</h1>
          <span className="spacer" />
          <button className="btn" disabled={busy} onClick={() => void bulkCreate()}>계정 일괄 생성</button>
          <button className="btn" onClick={() => setModal("create")}>재정부·관리자 계정 추가</button>
          <button className="btn" onClick={() => setModal("bulkLoginId")}>로그인 아이디 일괄 변경</button>
        </div>
        {rows && rows.some((r) => r.loginIdTemporary && r.status !== "closed") && (
          <p className="warn">임시 로그인 아이디(tech-planning+…)가 남은 계정이 {rows.filter((r) => r.loginIdTemporary && r.status !== "closed").length}개 있습니다. 운영에서 등록을 받기 전에 실제 주소로 바꿔 주세요.</p>
        )}
        {msg && <p className="ok">{msg}</p>}
        <ErrorLine msg={err} />
        {pwResults && <PasswordResults res={pwResults.res} mode={pwResults.mode} label={labelOf} onClose={() => setPwResults(null)} />}
        {resetResults && <ResetResults results={resetResults} label={labelOf} onClose={() => setResetResults(null)} />}
        {loginIdResults && <LoginIdResults results={loginIdResults} />}
        <div className="split" style={{ marginTop: "1rem" }}>
          <div className={selected ? "hide-phone" : ""}>
            <DefaultPasswordPanel />
            <div className="card stack" style={{ marginTop: "0.75rem" }}>
              <input id="account-filter" aria-label="아이디·이름·부서 코드 검색" placeholder="아이디·이름·부서 코드 검색" value={q} onChange={(e) => setQ(e.target.value)} className="ui-input" />
              <FilterGrid>
                <select className="ui-input" aria-label="계정 종류" value={type} onChange={(e) => setType(e.target.value)}>
                  <option value="">모든 종류</option>
                  {Object.entries(ACCOUNT_TYPE_TEXT).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
                <select className="ui-input" aria-label="계정 상태" value={status} onChange={(e) => setStatus(e.target.value)}>
                  <option value="">모든 상태</option>
                  {Object.entries(STATUS_TEXT).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </FilterGrid>
              {checked.size > 0 && (
                <div className="stack">
                  <span role="status">{checked.size}개 선택 · 화면 안 {visibleChecked.length}개 · 필터 밖 {hiddenChecked}개</span>
                  {hiddenChecked > 0 && (
                    <div><Button variant="secondary" onClick={() => setChecked(new Set(visibleChecked))}>
                      필터 밖 선택 해제
                    </Button></div>
                  )}
                  <div className="row">
                    <button className="btn" onClick={() => openBulk("setPw", [...checked])}>비밀번호 변경</button>
                    <button className="btn" onClick={() => openBulk("setDefault", [...checked])}>기본 비밀번호로 변경</button>
                    <button className="btn danger" onClick={() => openBulk("reset", [...checked])}>초기화 (최대 {MAX_BULK_ACCOUNTS}개)</button>
                    <button className="btn ghost" onClick={() => setChecked(new Set())}>선택 해제</button>
                  </div>
                </div>
              )}
            </div>
            <div className="card acct-list" style={{ padding: 0, marginTop: "0.75rem" }}>
              {rows === null && <p style={{ padding: "1rem" }}>불러오는 중…</p>}
              {shown.length > 0 && (
                <div className="list-item acct-list-head">
                  <label className="row" style={{ gap: "0.4rem" }}>
                    <input type="checkbox" checked={allShownChecked} onChange={(e) => toggleAll(e.target.checked)} />
                    화면에 보이는 계정 전체 선택 ({shown.length})
                  </label>
                </div>
              )}
              {shown.map((r) => (
                <div key={r.accountId} className={`list-item ${selected === r.accountId ? "active" : ""}`}>
                  <div className="row">
                    <div className="row" style={{ gap: "0.4rem" }}>
                      <Button id={`account-detail-${r.accountId}`} variant="text"
                        aria-label={`${r.label} 상세`} aria-expanded={selected === r.accountId} onClick={() => setSelected(r.accountId)}>
                        <strong>{r.label}</strong>
                      </Button>
                      <input
                        type="checkbox"
                        aria-label={`${r.label} 선택`}
                        checked={checked.has(r.accountId)}
                        onChange={(e) => {
                          const n = new Set(checked);
                          if (e.target.checked) n.add(r.accountId);
                          else n.delete(r.accountId);
                          setChecked(n);
                        }}
                      />
                    </div>
                    <span className="row" style={{ gap: "0.4rem" }}>
                      {r.passwordGate === "must_change" && <span className="badge warn">비밀번호 변경 대기</span>}
                      {r.passwordGate === "expired" && <span className="badge danger">비밀번호 기한 지남</span>}
                      <span className={`badge ${STATUS_BADGE[r.status] ?? ""}`}>{STATUS_TEXT[r.status] ?? r.status}</span>
                      <Menu
                        label={`${r.label} 작업`}
                        items={[
                          { label: "비밀번호 변경", disabled: !canSetPassword(r), onSelect: () => openBulk("setPw", [r.accountId]) },
                          { label: "기본 비밀번호로 변경", disabled: !canSetPassword(r), onSelect: () => openBulk("setDefault", [r.accountId]) },
                          { label: "초기화", danger: true, disabled: r.status === "closed", onSelect: () => openBulk("reset", [r.accountId]) },
                          ...(rememberSwitch !== "off" ? [{
                            label: "모든 기기 로그아웃", danger: true, disabled: !r.hasLogin || r.accountId === me?.accountId,
                            onSelect: () => setEndSessions(r),
                          }] : []),
                        ]}
                      />
                    </span>
                  </div>
                  <div className="muted">
                    {r.loginId ?? r.accountId}
                    {r.loginIdTemporary ? " (임시)" : ""} · {r.holderName ?? "담당자 없음"} · 알림 이메일 {r.verifiedEmails ?? 0}개{r.openAssignments ? ` · 처리할 청구 ${r.openAssignments}건` : ""}
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div className={!selected ? "hide-phone" : ""}>
            {selected ? (
              <AccountDetail
                key={`${selected}-${detailKey}`}
                accountId={selected}
                row={rows?.find((r) => r.accountId === selected)}
                onBack={backToAccounts}
                onChanged={() => void load()}
                onBulk={openBulk}
              />
            ) : (
              <div className="card muted">왼쪽에서 계정을 고르세요.</div>
            )}
          </div>
        </div>
      </main>
      {endSessions && (
        <EndSessionsModal
          accountId={endSessions.accountId}
          label={endSessions.label}
          authUid={endSessions.authUid ?? null}
          reloadTarget={() => call<Detail>("adminGetAccount", { accountId: endSessions.accountId }).then((d) => d.account.authUid ?? null)}
          onClose={() => setEndSessions(null)}
          onDone={() => void load()}
        />
      )}
      {modal === "create" && <CreateAccountModal onClose={() => setModal(null)} onCreated={() => void load()} />}
      {modal === "bulkLoginId" && (
        <BulkLoginIdModal
          onClose={() => setModal(null)}
          onDone={(r) => {
            setLoginIdResults(r);
            setModal(null);
            void load();
          }}
        />
      )}
      {bulk && (
        <BulkActionModal
          kind={bulk.kind}
          ids={bulk.ids}
          rows={bulk.rows}
          onClose={() => setBulk(null)}
          onPasswords={(r, mode) => {
            setPwResults({ res: r, mode });
            setResetResults(null);
            afterBulk();
            window.scrollTo({ top: 0 });
          }}
          onReset={(r) => {
            setResetResults(r);
            setPwResults(null);
            afterBulk();
            window.scrollTo({ top: 0 });
          }}
        />
      )}
    </StaffLayout>
  );
}
