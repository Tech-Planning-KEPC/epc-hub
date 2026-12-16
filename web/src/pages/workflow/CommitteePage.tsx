// /app/committee — 부장 결재 위임 (design 6.3, 8.2, 9.14.1, 9.14.3): leader account status, set/release approval
// redirect on any department (빈자리 or 임시 위임 when the leader is active: 끝나는 날, 대기 건 넘기기, 해제 때
// 되돌리기), and [초기화] of the committee's dept accounts (checkboxes, reason, re-auth, per-account results).
// Chairs see their committee; admins pick any committee. Below the departments: redirect history (period, moved/routed/
// returned counts, who set it) so load piling up on one leader can be noticed (6.3, 8.2 리다이렉트 이력).
// Chairs also get [모든 기기 로그아웃] per dept leader account (9.10.2 A/D6; hidden while the remember switch is off).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addDays, pacificDate } from "@shared/time";
import { StaffLayout } from "../../components/StaffLayout";
import { useSession } from "../../lib/session";
import { call } from "../../lib/api";
import { errorText } from "../../lib/errors";
import "../accounts/errorTexts";
import { Modal } from "./Modal";
import { ACCOUNT_STATUS_LABEL } from "./adminApi";
import { fmtDate, fmtDateTime } from "./format";
import { Button, Field, FormGrid, Notice, PageTitle, Sheet, Stack } from "../../ui";
import { isCancelled, useReauth } from "../accounts/components";
import { EndSessionsModal } from "../accounts/EndSessionsModal";
import { endSessionsTarget, type EndTarget } from "./endSessionsTarget";

interface DeptView {
  code: string;
  name: string;
  active: boolean;
  /** authUid: 9.10.2 D6 expectAuthUid (the linked login, only inside the caller's scope; null when none). */
  leader: { accountId: string; status: string; holderName: string | null; openAssignments: number; processable: boolean; authUid?: string | null } | null;
  redirect: {
    toDeptCode: string;
    toDeptName: string;
    toId: string;
    reason: string;
    setAt: number | null;
    kind: "vacancy" | "delegation";
    endsOn: string | null;
    moveExisting: boolean;
    inEffect: boolean;
    pendingOnOriginal: number;
  } | null;
  redirectVersion: number;
  receivesFrom: { code: string; name: string }[];
}
interface Result {
  committee: { code: string; name: string; chairId: string | null } | null;
  committees: { code: string; name: string; active: boolean }[];
  departments: DeptView[];
}

export interface RedirectHistoryView {
  id: string;
  deptCode: string;
  departmentName: string;
  committeeCode: string;
  toDeptCode: string;
  toDeptName: string | null;
  toId: string;
  reason: string;
  setBy: { accountId: string; holderName: string | null } | null;
  setAt: number | null;
  endedAt: number | null;
  kind: "vacancy" | "delegation";
  endsOn: string | null;
  endKind: "changed" | "cleared" | "auto_cleared" | "expired" | "target_unavailable" | null;
  endedBy: { accountId: string; holderName: string | null } | "system" | null;
  endReason: string | null;
  current: boolean;
  movedCount: number;
  routedCount: number;
  returnedCount: number;
}

const END_LABEL: Record<string, string> = {
  changed: "대상 변경",
  cleared: "해제",
  auto_cleared: "부장 등록으로 자동 해제",
  expired: "끝나는 날 지나 해제",
  target_unavailable: "대상 부장이 처리할 수 없어 자동 해제",
};
const KIND_LABEL: Record<string, string> = { vacancy: "빈자리", delegation: "임시 위임" };
const DAY_MS = 86_400_000;

export function RedirectHistory({ committeeCode, refreshKey }: { committeeCode?: string; refreshKey?: number }) {
  const [items, setItems] = useState<RedirectHistoryView[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setErr(null);
    call<{ items: RedirectHistoryView[] }>("listRedirectHistory", committeeCode ? { committeeCode } : {})
      .then((r) => setItems(r.items))
      .catch((e) => setErr(e.message));
  }, [committeeCode, refreshKey]);
  if (err) return <p className="error">{err}</p>;
  if (!items) return <p className="muted">불러오는 중…</p>;
  if (!items.length) return <p className="muted">위임 이력이 없습니다.</p>;
  // Load per target leader over the listed periods (to spot one leader absorbing many departments).
  const load = new Map<string, number>();
  for (const i of items) load.set(i.toId, (load.get(i.toId) ?? 0) + i.movedCount + i.routedCount);
  return (
    <div className="ui-table-scroll table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>부서</th>
            <th>받은 부서</th>
            <th>기간</th>
            <th>이동·배정 건수</th>
            <th className="hide-phone">설정</th>
            <th className="hide-phone">종료</th>
          </tr>
        </thead>
        <tbody>
          {items.map((h) => {
            const end = h.endedAt ?? (h.current ? Date.now() : null);
            const days = h.setAt && end ? Math.max(1, Math.ceil((end - h.setAt) / DAY_MS)) : null;
            return (
              <tr key={h.id}>
                <td>{h.deptCode} {h.departmentName}</td>
                <td>
                  {h.toDeptName ?? h.toDeptCode} <span className="badge">{KIND_LABEL[h.kind] ?? h.kind}</span>
                  <div className="muted">{h.toId} (총 {load.get(h.toId) ?? 0}건)</div>
                </td>
                <td>
                  {fmtDate(h.setAt ?? 0)} ~ {h.current ? <span className="badge warn">진행 중</span> : h.endedAt ? fmtDate(h.endedAt) : "종료"}
                  {h.endsOn && <div className="muted">끝나는 날 {h.endsOn}</div>}
                  {days !== null && <div className="muted">{days}일</div>}
                </td>
                <td>
                  {h.movedCount + h.routedCount}건
                  <div className="muted">
                    대기 이동 {h.movedCount} · 새 청구 {h.routedCount}
                    {h.returnedCount ? ` · 되돌림 ${h.returnedCount}` : ""}
                  </div>
                </td>
                <td className="hide-phone">
                  {h.setBy ? `${h.setBy.accountId}${h.setBy.holderName ? " " + h.setBy.holderName : ""}` : "—"}
                  <div className="muted">{h.reason}</div>
                </td>
                <td className="hide-phone">
                  {h.endKind ? END_LABEL[h.endKind] ?? h.endKind : h.current ? "" : "—"}
                  {h.endedAt ? <div className="muted">{fmtDateTime(h.endedAt)}</div> : null}
                  {h.endedBy && h.endedBy !== "system" && (
                    <div className="muted">{h.endedBy.accountId}{h.endedBy.holderName ? " " + h.endedBy.holderName : ""}</div>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Leader accounts the [초기화] checkboxes offer (the server decides per account; skipped ones show in the result). */
const resettable = (d: DeptView) => !!d.leader && d.leader.status !== "unregistered";

export default function CommitteePage() {
  const { account, rememberSwitch } = useSession();
  const isAdmin = account?.accountType === "admin";
  const isChair = account?.accountType === "chair";
  const [endSessions, setEndSessions] = useState<EndTarget | null>(null);
  const [code, setCode] = useState<string>("");
  const [data, setData] = useState<Result | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [editing, setEditing] = useState<DeptView | null>(null);
  const [historyKey, setHistoryKey] = useState(0);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [resetting, setResetting] = useState(false);

  const load = useCallback(() => {
    setErr(null);
    call<Result>("getCommitteeDepartments", isAdmin && code ? { committeeCode: code } : {})
      .then(setData)
      .catch((e) => setErr(e.message));
  }, [isAdmin, code]);
  useEffect(() => {
    if (account) load();
  }, [account, load]);
  useEffect(() => setChecked(new Set()), [code]);

  const toggle = (id: string, on: boolean) => {
    const n = new Set(checked);
    if (on) n.add(id);
    else n.delete(id);
    setChecked(n);
  };

  return (
    <StaffLayout allow={["chair", "admin"]}>
      <main className="page">
        <PageTitle>부장 결재 위임</PageTitle>
        {isAdmin && data && (
          <FormGrid className="wf-committee-pick">
            <Field label="위원회">
              <select value={code} onChange={(e) => setCode(e.target.value)}>
                <option value="">고르세요</option>
                {data.committees.map((c) => (
                  <option key={c.code} value={c.code}>{c.code}. {c.name}{c.active ? "" : " (사용 중지)"}</option>
                ))}
              </select>
            </Field>
          </FormGrid>
        )}
        {err && <p className="error">{err}</p>}
        {msg && <p className="ok">{msg}</p>}
        {data?.committee && (
          <>
            <section className="wf-delegation stack" aria-labelledby="delegation-depts">
              <div>
                <h2 id="delegation-depts">{data.committee.name} 부서</h2>
                <p className="muted">부장 자리가 비었거나 부장이 잠시 결재하기 어려우면 같은 위원회의 다른 부장에게 결재를 맡길 수 있습니다.</p>
              </div>
              <div className="wf-delegation-grid">
                {data.departments.map((dept) => (
                  <DepartmentDelegation key={dept.code} dept={dept} checked={checked}
                    onSelect={toggle} onEdit={() => setEditing(dept)}
                    endTarget={endSessionsTarget(dept, { isChair, rememberSwitch })} onEndSessions={setEndSessions} />
                ))}
              </div>
            </section>
            <div className="row wf-mt">
              <span className="muted">선택한 부장 계정 {checked.size}개</span>
              <span className="spacer" />
              <Button variant="danger" block={false} disabled={checked.size === 0} onClick={() => setResetting(true)}>
                초기화
              </Button>
            </div>
            {!isAdmin && (
              <p className="muted">위원장은 한 요청에 5개, 위원회마다 하루 5개까지 초기화할 수 있습니다. 더 필요하면 관리자에게 요청해 주세요.</p>
            )}
            <h2>위임 이력</h2>
            <p className="muted">기간마다 대신 받은 부장에게 넘어간 청구 수(대기 중이던 청구 이동 + 새로 들어온 청구)와 해제 때 되돌린 수입니다.</p>
            <RedirectHistory committeeCode={data.committee.code} refreshKey={historyKey} />
          </>
        )}
        {isAdmin && !code && data && (
          <>
            <h2>전체 위임 이력</h2>
            <RedirectHistory refreshKey={historyKey} />
          </>
        )}
        {editing && data && (
          <RedirectDialog
            dept={editing}
            all={data.departments}
            onClose={() => setEditing(null)}
            onDone={(message) => {
              setEditing(null);
              setMsg(message);
              load();
              setHistoryKey((key) => key + 1);
            }}
          />
        )}
        {endSessions && (
          <EndSessionsModal
            accountId={endSessions.accountId}
            label={endSessions.label}
            authUid={endSessions.authUid}
            reloadTarget={() =>
              call<Result>("getCommitteeDepartments", {}).then((r) => {
                setData(r);
                return r.departments.find((d) => d.leader?.accountId === endSessions.accountId)?.leader?.authUid ?? null;
              })
            }
            onClose={() => setEndSessions(null)}
            onDone={load}
          />
        )}
        {resetting && data && (
          <ResetDialog
            accounts={data.departments
              .filter((d) => d.leader && checked.has(d.leader.accountId))
              .map((d) => ({ accountId: d.leader!.accountId, name: d.name }))}
            chairLimits={!isAdmin}
            onClose={(changed) => {
              setResetting(false);
              if (changed) {
                setChecked(new Set());
                load();
              }
            }}
          />
        )}
      </main>
    </StaffLayout>
  );
}

function DepartmentDelegation({ dept, checked, onSelect, onEdit, endTarget, onEndSessions }: {
  dept: DeptView;
  checked: Set<string>;
  onSelect: (id: string, on: boolean) => void;
  onEdit: () => void;
  endTarget: EndTarget | null;
  onEndSessions: (t: EndTarget) => void;
}) {
  const { leader, redirect } = dept;
  const leaderActive = leader?.status === "active";
  return (
    <article className="card wf-delegation-card" aria-labelledby={`delegation-dept-${dept.code}`}>
      <div className="wf-delegation-heading">
        <h3 id={`delegation-dept-${dept.code}`}>{dept.code} {dept.name}</h3>
        {!dept.active && <span className="badge">부서 사용 중지</span>}
        <span className={`badge ${leaderActive ? "ok" : "warn"}`}>
          {leader ? ACCOUNT_STATUS_LABEL[leader.status] ?? leader.status : "부장 없음"}
        </span>
      </div>
      {leader && <p className="muted">{leader.holderName ? `${leader.holderName} · ` : ""}{leader.accountId}
        {leaderActive && !leader.processable && " · 비밀번호 변경 전"}</p>}
      {!leaderActive && leader && leader.openAssignments > 0 && !redirect && (
        <p className="warn">대기 중인 청구 {leader.openAssignments}건</p>
      )}
      <div className="wf-delegation-status">
        {redirect ? <>
          <div className="wf-delegation-heading">
            <strong>받는 부서 · {redirect.toDeptName}</strong>
            <span className="badge">{KIND_LABEL[redirect.kind] ?? redirect.kind}</span>
          </div>
          <p className="muted">{redirect.reason}
            {redirect.setAt ? ` · ${fmtDate(redirect.setAt)} 시작` : ""}
            {redirect.endsOn ? ` · ${redirect.endsOn}까지` : ""}
            {!redirect.inEffect && " · 위임 기간 만료"}</p>
          {redirect.pendingOnOriginal > 0 && (
            <p className="warn">원래 부장에게 대기 {redirect.pendingOnOriginal}건이 남아 있습니다.</p>
          )}
        </> : <p className="muted">위임한 결재 없음</p>}
        {dept.receivesFrom.length > 0 && (
          <p className="muted">대신 결재 중 · {dept.receivesFrom.map(({ name }) => name).join(", ")}</p>
        )}
      </div>
      <div className="wf-delegation-card-actions">
        {leader && resettable(dept) && (
          <label className="wf-delegation-check">
            <input type="checkbox" aria-label={`${dept.name} 부장 계정 선택`}
              checked={checked.has(leader.accountId)} onChange={(event) => onSelect(leader.accountId, event.target.checked)} />
            계정 선택
          </label>
        )}
        {(redirect || (dept.active && leader)) && (
          <Button variant={redirect ? "secondary" : "primary"} block={false} onClick={onEdit}>
            {redirect ? "위임 관리" : "위임 설정"}
          </Button>
        )}
        {endTarget && (
          <Button variant="danger" block={false} disabled={!endTarget.authUid} aria-label={`${dept.name} 부장 계정 모든 기기 로그아웃`}
            onClick={() => onEndSessions(endTarget)}>
            모든 기기 로그아웃
          </Button>
        )}
      </div>
    </article>
  );
}

function RedirectDialog({ dept, all, onClose, onDone }: {
  dept: DeptView;
  all: DeptView[];
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  // The server checks the target and the current assignment again before changing it.
  const targets = all.filter((d) => d.code !== dept.code && d.active && d.leader?.processable && !d.redirect);
  const today = useMemo(() => pacificDate(new Date()), []);
  const maxDay = useMemo(() => addDays(today, 90), [today]);
  const [to, setTo] = useState(dept.redirect?.toDeptCode ?? "");
  const [reason, setReason] = useState("");
  const [endsOn, setEndsOn] = useState(dept.redirect?.endsOn ?? "");
  const [moveExisting, setMoveExisting] = useState(true);
  const [releasing, setReleasing] = useState(false);
  const [releaseReason, setReleaseReason] = useState("");
  const [returnMoved, setReturnMoved] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const releaseInput = useRef<HTMLInputElement>(null);
  const releaseButton = useRef<HTMLButtonElement>(null);
  const focusStep = useRef(false);
  const leaderActive = dept.leader?.status === "active";
  const endsOnBad = !!endsOn && (endsOn < today || endsOn > maxDay);
  const inputReason = releasing ? releaseReason : reason;
  const noChange = to === dept.redirect?.toDeptCode && (endsOn || null) === (dept.redirect?.endsOn ?? null);
  const cannotConfirm = inputReason.trim().length < 5 || (!releasing && (!to || endsOnBad || noChange));

  useEffect(() => {
    if (!focusStep.current) return;
    focusStep.current = false;
    (releasing ? releaseInput.current : releaseButton.current)?.focus();
  }, [releasing]);

  function changeStep(release: boolean) {
    focusStep.current = true;
    setErr(null);
    setReleasing(release);
  }

  async function submit() {
    if (busy || cannotConfirm) return;
    setBusy(true);
    setErr(null);
    try {
      if (releasing) {
        await call("setLeaderRedirect", { deptCode: dept.code, toDeptCode: null, reason: releaseReason.trim(), returnMoved });
        onDone(`${dept.name}의 위임을 해제했습니다.${returnMoved ? " 넘어간 대기 건은 곧 원래 부장에게 돌아갑니다." : ""}`);
      } else {
        await call("setLeaderRedirect", { deptCode: dept.code, toDeptCode: to, reason: reason.trim(), endsOn: endsOn || null, moveExisting });
        const name = all.find((d) => d.code === to)?.name;
        onDone(`${dept.name}의 승인 요청을 ${name}(으)로 보냅니다.${moveExisting ? " 대기 중이던 청구도 곧 넘어갑니다." : ""}`);
      }
    } catch (error) {
      setErr(error instanceof Error ? error.message : "위임을 처리하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open className="wf-delegation-sheet" title={`${dept.name} ${releasing ? "위임 해제" : "결재 위임"}`}
      onCancel={() => releasing ? changeStep(false) : onClose()} cancelLabel={releasing ? "이전" : "닫기"}
      onConfirm={() => void submit()} confirmLabel={releasing ? "위임 해제" : dept.redirect ? "변경 저장" : "위임 설정"}
      busy={busy} confirmDisabled={cannotConfirm} destructive={releasing}>
      <Stack gap="small">
        {releasing ? <>
          <p className="muted">위임을 해제하면 새 청구는 원래 부서의 결재 배정 기준을 따릅니다.</p>
          <Field label="해제 사유 (5자 이상)">
            <input ref={releaseInput} value={releaseReason} maxLength={200} placeholder="예: 부장 복귀"
              disabled={busy} onChange={(event) => setReleaseReason(event.target.value)} />
          </Field>
          <label className="wf-delegation-check">
            <input type="checkbox" checked={returnMoved} disabled={busy} onChange={(event) => setReturnMoved(event.target.checked)} />
            넘어간 대기 건 되돌리기
          </label>
          {returnMoved && <p className="muted">아직 부장 결재를 기다리는 건만 돌아갑니다. 원래 부장이 처리할 수 없으면 기존 배정을 유지합니다.</p>}
        </> : <>
          {dept.redirect ? (
            <div className="wf-delegation-current">
              <div><strong>현재 위임 · {dept.redirect.toDeptName}</strong>
                {dept.redirect.endsOn && <p className="muted">{dept.redirect.endsOn}까지</p>}</div>
              <Button ref={releaseButton} variant="danger" block={false} disabled={busy}
                onClick={() => changeStep(true)}>위임 해제</Button>
            </div>
          ) : <p className="muted">{leaderActive
            ? "위임 기간에는 이 부서의 결재 요청이 대신 맡을 부장에게 갑니다."
            : "새 부장이 등록할 때까지 다른 부장에게 결재를 맡길 수 있습니다."}</p>}
          <div className="wf-delegation-fields">
            <Field label="대신 맡을 부장" hint={targets.length === 0 ? "맡길 수 있는 부장이 없습니다. 관리자에게 결재자 재지정을 요청해 주세요." : undefined}>
              <select value={to} disabled={busy} onChange={(event) => setTo(event.target.value)}>
                <option value="">부서·담당자 선택</option>
                {targets.map((target) => (
                  <option key={target.code} value={target.code}>
                    {target.name} · {target.leader?.holderName ?? target.leader?.accountId}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="종료일" optional hint="비워 두면 직접 해제할 때까지 유지됩니다."
              error={endsOnBad ? "오늘부터 90일 안의 날짜를 골라 주세요." : undefined}>
              <input type="date" value={endsOn} min={today} max={maxDay} disabled={busy}
                onChange={(event) => setEndsOn(event.target.value)} />
            </Field>
          </div>
          <Field label="위임 사유 (5자 이상)">
            <input value={reason} maxLength={200} disabled={busy} placeholder={leaderActive ? "예: 부장 출장" : "예: 부장 미선출"}
              onChange={(event) => setReason(event.target.value)} />
          </Field>
          <label className="wf-delegation-check">
            <input type="checkbox" checked={moveExisting} disabled={busy} onChange={(event) => setMoveExisting(event.target.checked)} />
            대기 중인 건도 넘기기
          </label>
          {!moveExisting && <p className="muted">대기 건은 원래 부장에게 남고, 위임을 해제하면 다시 처리할 수 있습니다.</p>}
        </>}
        {err && <Notice tone="error" live>{err}</Notice>}
      </Stack>
    </Sheet>
  );
}

// ---------- [초기화] (9.14.3: 위원장은 자기 위원회 부장 계정만; callable resetAccounts) ----------

interface ResetResult {
  accountId: string;
  outcome: "reset" | "skipped" | "failed";
  reason?: string;
  openAssignments?: number;
}

const OUTCOME_LABEL: Record<ResetResult["outcome"], string> = { reset: "초기화함", skipped: "건너뜀", failed: "실패" };

function ResetDialog({
  accounts,
  chairLimits,
  onClose,
}: {
  accounts: { accountId: string; name: string }[];
  chairLimits: boolean;
  onClose: (changed: boolean) => void;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [results, setResults] = useState<ResetResult[] | null>(null);
  // One request id per dialog: pressing again after a cut connection does not count twice (9.14.10 D).
  const [requestId] = useState(() => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`));
  const { run, dialog } = useReauth();
  const tooMany = chairLimits && accounts.length > 5;
  const nameOf = new Map(accounts.map((a) => [a.accountId, a.name]));

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      const r = await run(() =>
        call<{ results: ResetResult[] }>("resetAccounts", { accountIds: accounts.map((a) => a.accountId), reason: reason.trim(), requestId }),
      );
      setResults(r.results);
    } catch (e: any) {
      if (!isCancelled(e)) setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="부장 계정 초기화" busy={busy} destructive onClose={() => onClose(!!results)}>
      {results ? (
        <Stack gap="field">
          <div className="ui-table-scroll table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>계정</th>
                  <th>결과</th>
                  <th>남은 청구</th>
                </tr>
              </thead>
              <tbody>
                {results.map((x) => (
                  <tr key={x.accountId}>
                    <td>
                      {x.accountId}
                      <div className="muted">{nameOf.get(x.accountId) ?? ""}</div>
                    </td>
                    <td>
                      <span className={`badge ${x.outcome === "reset" ? "ok" : "warn"}`}>{OUTCOME_LABEL[x.outcome] ?? x.outcome}</span>
                      {x.reason && <div className="muted">{errorText(x.reason)}</div>}
                    </td>
                    <td>{x.openAssignments ?? 0}건</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted">배정된 청구는 그대로 남습니다. 필요하면 부장 결재 위임을 설정해 주세요.</p>
          <div className="row">
            <span className="spacer" />
            {results.some((r) => r.reason === "signature_ledger_pending" || r.reason === "reset_incomplete") && (
              <Button disabled={busy} onClick={() => void submit()}>이어서 초기화</Button>
            )}
            <button className="btn primary" onClick={() => onClose(true)}>닫기</button>
          </div>
        </Stack>
      ) : (
        <Stack gap="field">
          <p>
            선택한 {accounts.length}개 계정({accounts.map((a) => a.name).join(", ")})의 담당자 정보와 로그인 수단을 지웁니다. 새 담당자는
            등록 신청을 거쳐야 합니다.
          </p>
          <p>이미 승인한 청구를 포함해 저장한 서명과 승인 당시 서명 이미지·이메일·전화번호가 삭제됩니다. 승인 이름과 일시는 남습니다.</p>
          {chairLimits && (
            <p className="muted">위원장은 한 요청에 5개, 위원회마다 하루 5개까지 초기화할 수 있습니다. 넘으면 관리자에게 요청해 주세요.</p>
          )}
          {tooMany && <Notice tone="error">한 번에 5개까지 고를 수 있습니다.</Notice>}
          <Field label="사유 (5자 이상)">
            <input value={reason} maxLength={200} placeholder="예: 부장 교체" onChange={(e) => setReason(e.target.value)} />
          </Field>
          {err && <p className="error">{err}</p>}
          <div className="row">
            <button className="btn" disabled={busy} onClick={() => onClose(false)}>취소</button>
            <span className="spacer" />
            <button className="btn danger" disabled={busy || tooMany || reason.trim().length < 5} onClick={() => void submit()}>
              {busy ? "처리 중…" : "초기화"}
            </button>
          </div>
        </Stack>
      )}
      {dialog}
    </Modal>
  );
}
