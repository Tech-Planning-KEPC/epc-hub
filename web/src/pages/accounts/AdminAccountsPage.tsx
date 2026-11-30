// /admin/accounts: 계정 관리 (8.2). List + detail side by side on desktop, detail replaces list on phones.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { call } from "../../lib/api";
import { errorText } from "../../lib/errors";
import { StaffLayout } from "../../components/StaffLayout";
import { ErrorLine, Modal, isCancelled, useReauth } from "./components";
import { ACCOUNT_TYPE_TEXT, STATUS_BADGE, STATUS_TEXT, fmtTime, messageOf } from "./flows";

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
  initialLoginUntil: number | null;
  initialLoginFailures: number;
  initialLoginUsable: boolean;
  resettingFor: string | null;
  hasLogin: boolean;
  lastLoginAt: number | null;
  verifiedEmails?: number;
}

interface Detail {
  account: AccountRow;
  holders: { round: number; holderName: string | null; approvedBy: { accountId: string; holderName: string | null } | null; method: string | null; activatedAt: number | null; endedAt: number | null }[];
  emails: { emailId: string; email: string; status: string }[];
  requests: { requestId: string; kind: string; source: string; status: string; createdAt: number | null; applicantName: string | null }[];
  redirectTargetOf: { code: string; name: string }[];
}

type ResetResult =
  | { accountId: string; result: "reset" }
  | { accountId: string; result: "blocked"; reason: string; openCount: number; openClaims: { claimId: string; claimNo: string; status: string }[] }
  | { accountId: string; result: "error"; reason: string };

type Action = null | { kind: "reset" | "quarantine" | "suspend" | "removeEmail" | "resetLink" | "create" | "bulkReset"; emailId?: string };

function ReasonForm({ label, busy, danger, onSubmit, onCancel, children }: { label: string; busy: boolean; danger?: boolean; onSubmit: (reason: string) => void; onCancel: () => void; children?: ReactNode }) {
  const [reason, setReason] = useState("");
  return (
    <>
      {children}
      <div className="field">
        <label>사유 (5자 이상, 기록에 남습니다)</label>
        <textarea rows={3} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <div className="row">
        <button className={`btn ${danger ? "danger" : "primary"}`} disabled={busy || reason.trim().length < 5} onClick={() => onSubmit(reason)}>
          {label}
        </button>
        <button className="btn" onClick={onCancel}>취소</button>
      </div>
    </>
  );
}

function BlockedList({ results }: { results: ResetResult[] }) {
  const reasons: Record<string, string> = {
    open_assignments: "처리할 청구가 남아 있습니다. 담당자에게 처리 요청 메일을 보냈습니다(관리자 참조).",
    finance_open_work: "유일한 재정부 계정이고 재정부 단계 청구가 남아 있습니다.",
  };
  return (
    <div className="stack">
      {results.map((r) => (
        <div key={r.accountId} className="card">
          <b>{r.accountId}</b>{" "}
          {r.result === "reset" ? (
            <span className="badge ok">리셋됨</span>
          ) : r.result === "blocked" ? (
            <>
              <span className="badge warn">보류</span>
              <p>{reasons[r.reason] ?? r.reason}</p>
              {r.openClaims.length > 0 && (
                <ul>
                  {r.openClaims.map((c) => (
                    <li key={c.claimId}>
                      {c.claimNo} ({c.status})
                    </li>
                  ))}
                </ul>
              )}
              <p className="muted">끝내 처리할 수 없으면 남은 건을 결재자 재지정으로 넘긴 뒤 다시 리셋해 주세요.</p>
            </>
          ) : (
            <span className="badge danger">{errorText(r.reason)}</span>
          )}
        </div>
      ))}
    </div>
  );
}

function AccountDetail({ accountId, onBack, onChanged }: { accountId: string; onBack: () => void; onChanged: () => void }) {
  const { run, dialog } = useReauth();
  const [d, setD] = useState<Detail | null>(null);
  const [action, setAction] = useState<Action>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [resetResults, setResetResults] = useState<ResetResult[] | null>(null);
  const [linkMethod, setLinkMethod] = useState("");
  const [linkEmail, setLinkEmail] = useState("");
  const [recovery, setRecovery] = useState("");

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
    setResetResults(null);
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

  if (!d) return <div className="card">{err ? <ErrorLine msg={err} /> : "불러오는 중…"}</div>;
  const a = d.account;
  const canSuspend = (a.accountType === "finance" || a.accountType === "admin") && ["active", "unregistered", "pending_approval"].includes(a.status);
  const verifiedEmails = d.emails.filter((e) => e.status === "verified");

  return (
    <div className="stack">
      {dialog}
      <button className="btn ghost acct-detail-back only-narrow" onClick={onBack}>← 목록</button>
      <div className="card">
        <div className="row">
          <h2 style={{ margin: 0 }}>{a.label}</h2>
          <span className={`badge ${STATUS_BADGE[a.status] ?? ""}`}>{STATUS_TEXT[a.status] ?? a.status}</span>
          {a.resettingFor === "quarantine" && <span className="badge danger">격리됨</span>}
        </div>
        <dl className="kv" style={{ marginTop: "0.75rem" }}>
          <dt>아이디</dt>
          <dd>
            <code>{a.accountId}</code>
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
          {a.status === "unregistered" && (
            <>
              <dt>처음 로그인</dt>
              <dd>
                {a.initialLoginUsable ? `가능 (${fmtTime(a.initialLoginUntil)}까지, 실패 ${a.initialLoginFailures}회)` : <span className="warn">기한 지남 또는 잠김 → [등록 권한 재발급]</span>}
              </dd>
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
      {resetResults && <BlockedList results={resetResults} />}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>관리 작업</h3>
        <div className="row">
          {a.status !== "closed" && (
            <button className="btn" disabled={busy} onClick={() => setAction({ kind: "reset" })}>
              {a.status === "resetting" && a.resettingFor !== "quarantine" ? "리셋 이어서 하기" : "계정 리셋"}
            </button>
          )}
          {(a.status === "unregistered" || a.status === "pending_approval") && (
            <button className="btn" disabled={busy} onClick={() => void act(() => call("adminReissueRegistration", { accountId }), "등록 권한을 다시 발급했습니다 (14일).")}>
              등록 권한 재발급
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
            <button className="btn danger" disabled={busy} onClick={() => setAction({ kind: "quarantine" })}>
              긴급 격리
            </button>
          )}
        </div>
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>알림 이메일</h3>
        {d.emails.length === 0 && <p className="muted">없음</p>}
        {d.emails.map((e) => (
          <div key={e.emailId} className="email-row">
            <span className="addr">{e.email}</span>
            <span className={`badge ${e.status === "verified" ? "ok" : "warn"}`}>{e.status === "verified" ? "확인됨" : "확인 전"}</span>
            <button className="btn ghost" disabled={busy} onClick={() => setAction({ kind: "removeEmail", emailId: e.emailId })}>
              삭제
            </button>
          </div>
        ))}
        <p className="muted">관리자는 남의 계정에 주소를 등록할 수 없습니다. 삭제만 할 수 있습니다.</p>
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>담당 회차 이력</h3>
        <div className="table-wrap">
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

      {action?.kind === "reset" && (
        <Modal title="계정 리셋" onClose={() => setAction(null)}>
          <ReasonForm label="리셋" danger busy={busy} onCancel={() => setAction(null)} onSubmit={(reason) => void act(() => call<ResetResult>("adminResetAccount", { accountId, reason }), (r) => (setResetResults([r]), r.result === "reset" ? "리셋했습니다. 새 담당자에게 아이디를 알려 주세요(처음 비밀번호 = 아이디, 14일)." : null))}>
            <p>담당자가 바뀐 경우에 씁니다. 지금 로그인은 바로 끝나고, 알림 이메일이 모두 지워지며, 새 담당자가 등록할 수 있게 미등록으로 바뀝니다.</p>
          </ReasonForm>
        </Modal>
      )}
      {action?.kind === "quarantine" && (
        <Modal title="긴급 격리" onClose={() => setAction(null)}>
          <ReasonForm label="격리" danger busy={busy} onCancel={() => setAction(null)} onSubmit={(reason) => void act(() => call("adminQuarantineAccount", { accountId, reason }), "격리했습니다. 모든 로그인이 끝났습니다. 배정된 건은 재지정한 뒤 리셋해 주세요.")}>
            <p>잘못된 사람이 등록했거나 로그인이 의심될 때 씁니다. 처리할 청구가 있어도 바로 모든 로그인을 끊습니다.</p>
          </ReasonForm>
        </Modal>
      )}
      {action?.kind === "suspend" && (
        <Modal title="계정 정지" onClose={() => setAction(null)}>
          <ReasonForm label="정지" danger busy={busy} onCancel={() => setAction(null)} onSubmit={(reason) => void act(() => call("adminSetAccountStatus", { accountId, status: "disabled", reason }), "정지했습니다.")} />
        </Modal>
      )}
      {action?.kind === "removeEmail" && (
        <Modal title="알림 이메일 삭제" onClose={() => setAction(null)}>
          <ReasonForm
            label="삭제"
            danger
            busy={busy}
            onCancel={() => setAction(null)}
            onSubmit={(reason) => void act(() => call("adminRemoveNotifyEmail", { accountId, emailId: action.emailId, reason }), "삭제했습니다. 그 주소로 안내 메일이 갑니다.")}
          >
            <p>{d.emails.find((e) => e.emailId === action.emailId)?.email}</p>
          </ReasonForm>
        </Modal>
      )}
      {action?.kind === "resetLink" && (
        <Modal title="비밀번호 재설정 링크" onClose={() => setAction(null)}>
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
            <button className="btn" onClick={() => setAction(null)}>
              취소
            </button>
          </div>
        </Modal>
      )}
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
    <Modal title="재정부·관리자 계정 추가" onClose={onClose}>
      {dialog}
      <div className="field">
        <label>종류</label>
        <select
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
        <label>아이디</label>
        <input value={id} onChange={(e) => setId(e.target.value)} autoCapitalize="none" />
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
        <button className="btn" onClick={onClose}>
          취소
        </button>
      </div>
    </Modal>
  );
}

export function AdminAccountsPage() {
  const { run, dialog } = useReauth();
  const [rows, setRows] = useState<AccountRow[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [type, setType] = useState("");
  const [status, setStatus] = useState("");
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [bulkResults, setBulkResults] = useState<ResetResult[] | null>(null);
  const [modal, setModal] = useState<null | "create" | "bulkReset">(null);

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
          (!q || `${r.accountId} ${r.label} ${r.holderName ?? ""} ${r.scopeCode ?? ""}`.toLowerCase().includes(q.toLowerCase())),
      ),
    [rows, q, type, status],
  );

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
      {dialog}
      <main className="page">
        <div className="row">
          <h1 style={{ margin: 0 }}>계정 관리</h1>
          <span className="spacer" />
          <button className="btn" disabled={busy} onClick={() => void bulkCreate()}>계정 일괄 생성</button>
          <button className="btn" onClick={() => setModal("create")}>재정부·관리자 계정 추가</button>
        </div>
        {msg && <p className="ok">{msg}</p>}
        <ErrorLine msg={err} />
        {bulkResults && <BlockedList results={bulkResults} />}
        <div className="split" style={{ marginTop: "1rem" }}>
          <div className={selected ? "hide-phone" : ""}>
            <div className="card stack">
              <input placeholder="아이디·이름·부서 코드 검색" value={q} onChange={(e) => setQ(e.target.value)} style={{ padding: "0.55rem", fontSize: 16, border: "1px solid var(--line)", borderRadius: 8 }} />
              <div className="row">
                <select value={type} onChange={(e) => setType(e.target.value)}>
                  <option value="">모든 종류</option>
                  {Object.entries(ACCOUNT_TYPE_TEXT).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
                <select value={status} onChange={(e) => setStatus(e.target.value)}>
                  <option value="">모든 상태</option>
                  {Object.entries(STATUS_TEXT).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </div>
              {checked.size > 0 && (
                <div className="row">
                  <span>{checked.size}개 선택</span>
                  <button className="btn danger" onClick={() => setModal("bulkReset")}>일괄 리셋</button>
                  <button className="btn ghost" onClick={() => setChecked(new Set())}>선택 해제</button>
                </div>
              )}
            </div>
            <div className="card acct-list" style={{ padding: 0, marginTop: "0.75rem" }}>
              {rows === null && <p style={{ padding: "1rem" }}>불러오는 중…</p>}
              {shown.map((r) => (
                <div key={r.accountId} className={`list-item ${selected === r.accountId ? "active" : ""}`} onClick={() => setSelected(r.accountId)}>
                  <div className="row">
                    <label onClick={(e) => e.stopPropagation()} className="row" style={{ gap: "0.4rem" }}>
                      <input
                        type="checkbox"
                        checked={checked.has(r.accountId)}
                        onChange={(e) => {
                          const n = new Set(checked);
                          if (e.target.checked) n.add(r.accountId);
                          else n.delete(r.accountId);
                          setChecked(n);
                        }}
                      />
                      <b>{r.label}</b>
                    </label>
                    <span className={`badge ${STATUS_BADGE[r.status] ?? ""}`}>{STATUS_TEXT[r.status] ?? r.status}</span>
                  </div>
                  <div className="muted">
                    {r.accountId} · {r.holderName ?? "담당자 없음"} · 알림 이메일 {r.verifiedEmails ?? 0}개{r.openAssignments ? ` · 처리할 청구 ${r.openAssignments}건` : ""}
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div className={!selected ? "hide-phone" : ""}>
            {selected ? (
              <AccountDetail accountId={selected} onBack={() => setSelected(null)} onChanged={() => void load()} />
            ) : (
              <div className="card muted">왼쪽에서 계정을 고르세요.</div>
            )}
          </div>
        </div>
      </main>
      {modal === "create" && <CreateAccountModal onClose={() => setModal(null)} onCreated={() => void load()} />}
      {modal === "bulkReset" && (
        <Modal title={`계정 ${checked.size}개 일괄 리셋`} onClose={() => setModal(null)}>
          <ReasonForm
            label="일괄 리셋"
            danger
            busy={busy}
            onCancel={() => setModal(null)}
            onSubmit={async (reason) => {
              setBusy(true);
              setErr(null);
              try {
                const r = await run(() => call<{ results: ResetResult[] }>("adminBulkResetAccounts", { accountIds: [...checked], reason }));
                setBulkResults(r.results);
                setChecked(new Set());
                setModal(null);
                await load();
              } catch (e) {
                if (!isCancelled(e)) setErr(messageOf(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            <p>리셋할 수 있는 계정만 리셋하고, 나머지는 이유와 함께 보여 줍니다. 처리할 청구가 남은 계정의 담당자에게는 처리 요청 메일이 자동으로 갑니다.</p>
          </ReasonForm>
        </Modal>
      )}
    </StaffLayout>
  );
}
