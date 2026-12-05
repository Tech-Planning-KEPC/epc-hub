// /app/committee — 우리 위원회 부서 (design 6.3, 8.2, 9.14.1, 9.14.3): leader account status, set/release approval
// redirect on any department (빈자리 or 임시 위임 when the leader is active: 끝나는 날, 대기 건 넘기기, 해제 때
// 되돌리기), and [초기화] of the committee's dept accounts (checkboxes, reason, re-auth, per-account results).
// Chairs see their committee; admins pick any committee. Below the table: redirect history (period, moved/routed/
// returned counts, who set it) so load piling up on one leader can be noticed (6.3, 8.2 리다이렉트 이력).
import { useCallback, useEffect, useMemo, useState } from "react";
import { addDays, pacificDate } from "@shared/time";
import { StaffLayout } from "../../components/StaffLayout";
import { useSession } from "../../lib/session";
import { call } from "../../lib/api";
import { errorText } from "../../lib/errors";
import "../accounts/errorTexts";
import { Modal } from "./Modal";
import { ACCOUNT_STATUS_LABEL } from "./adminApi";
import { fmtDate, fmtDateTime } from "./format";
import { Button, Field, FormGrid, Notice, PageTitle, Stack } from "../../ui";
import { isCancelled, useReauth } from "../accounts/components";

interface DeptView {
  code: string;
  name: string;
  active: boolean;
  leader: { accountId: string; status: string; holderName: string | null; openAssignments: number; processable: boolean } | null;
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
  if (!items.length) return <p className="muted">리다이렉트 이력이 없습니다.</p>;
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
  const { account } = useSession();
  const isAdmin = account?.accountType === "admin";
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
        <PageTitle>우리 위원회 부서</PageTitle>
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
            <p className="muted">
              부서로 온 승인 요청을 같은 위원회의 다른 부장에게 넘길 수 있습니다(리다이렉트). 부장이 있어도 출장 등으로 한동안 결재를
              못 하면 임시로 맡길 수 있습니다. 새 부장이 등록을 마치면 자동으로 풀립니다.
            </p>
            <div className="ui-table-scroll table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th aria-label="초기화 선택"></th>
                    <th>부서</th>
                    <th>부장 계정</th>
                    <th>상태</th>
                    <th className="hide-phone">담당자</th>
                    <th>리다이렉트</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {data.departments.map((d) => {
                    const leaderActive = d.leader?.status === "active";
                    const r = d.redirect;
                    return (
                      <tr key={d.code}>
                        <td>
                          {d.leader && resettable(d) && (
                            <input
                              type="checkbox"
                              aria-label={`${d.name} 부장 계정 선택`}
                              checked={checked.has(d.leader.accountId)}
                              onChange={(e) => toggle(d.leader!.accountId, e.target.checked)}
                            />
                          )}
                        </td>
                        <td>
                          {d.code} {d.name}
                          {!d.active && <span className="badge">사용 중지</span>}
                        </td>
                        <td>{d.leader?.accountId ?? "—"}</td>
                        <td>
                          <span className={`badge ${leaderActive ? "ok" : "warn"}`}>
                            {d.leader ? ACCOUNT_STATUS_LABEL[d.leader.status] ?? d.leader.status : "없음"}
                          </span>
                          {leaderActive && d.leader && !d.leader.processable && <div className="muted">비밀번호 변경 전</div>}
                          {!leaderActive && d.leader && d.leader.openAssignments > 0 && !r && (
                            <div className="warn">대기 중인 청구 {d.leader.openAssignments}건</div>
                          )}
                        </td>
                        <td className="hide-phone">{d.leader?.holderName ?? ""}</td>
                        <td>
                          {r ? (
                            <>
                              → {r.toDeptName} <span className="badge">{KIND_LABEL[r.kind] ?? r.kind}</span>
                              <div className="muted">
                                {r.reason}
                                {r.setAt ? ` · ${fmtDate(r.setAt)}` : ""}
                                {r.endsOn ? ` · ${r.endsOn}까지` : ""}
                                {!r.inEffect && " · 끝나는 날 지남(곧 해제)"}
                              </div>
                              {r.pendingOnOriginal > 0 && (
                                <div className="warn">처리 대기 (위임 중) {r.pendingOnOriginal}건: 원래 부장에게 남아 있습니다</div>
                              )}
                            </>
                          ) : d.receivesFrom.length ? (
                            <span className="muted">{d.receivesFrom.map((x) => x.name).join(", ")}의 요청을 받는 중</span>
                          ) : (
                            <span className="muted">없음</span>
                          )}
                        </td>
                        <td>
                          {(r || (d.active && d.leader)) && (
                            <button className="btn" onClick={() => setEditing(d)}>
                              {r ? "변경·해제" : "리다이렉트 설정"}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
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
            <h2>리다이렉트 이력</h2>
            <p className="muted">기간마다 대신 받은 부장에게 넘어간 청구 수(대기 중이던 청구 이동 + 새로 들어온 청구)와 해제 때 되돌린 수입니다.</p>
            <RedirectHistory committeeCode={data.committee.code} refreshKey={historyKey} />
          </>
        )}
        {isAdmin && !code && data && (
          <>
            <h2>전체 리다이렉트 이력</h2>
            <RedirectHistory refreshKey={historyKey} />
          </>
        )}
        {editing && data && (
          <Modal title={`${editing.name} 리다이렉트`} onClose={() => setEditing(null)}>
            <RedirectForm
              dept={editing}
              all={data.departments}
              onDone={(m) => {
                setEditing(null);
                setMsg(m);
                load();
                setHistoryKey((k) => k + 1);
              }}
            />
          </Modal>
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

function RedirectForm({ dept, all, onDone }: { dept: DeptView; all: DeptView[]; onDone: (msg: string) => void }) {
  // Targets: other open departments of the committee whose leader can process now and that are not redirected (6.3,
  // 9.14.10 C). The server re-checks everything, including the chain rules.
  const targets = all.filter((d) => d.code !== dept.code && d.active && d.leader?.processable && !d.redirect);
  const today = useMemo(() => pacificDate(new Date()), []);
  const maxDay = useMemo(() => addDays(today, 90), [today]);
  const [to, setTo] = useState(dept.redirect?.toDeptCode ?? "");
  const [reason, setReason] = useState("");
  const [endsOn, setEndsOn] = useState(dept.redirect?.endsOn ?? "");
  const [moveExisting, setMoveExisting] = useState(true);
  const [returnMoved, setReturnMoved] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const leaderActive = dept.leader?.status === "active";
  const endsOnBad = !!endsOn && (endsOn < today || endsOn > maxDay);

  async function run(toDeptCode: string | null) {
    setBusy(true);
    setErr(null);
    try {
      if (toDeptCode) {
        await call("setLeaderRedirect", { deptCode: dept.code, toDeptCode, reason: reason.trim(), endsOn: endsOn || null, moveExisting });
      } else {
        await call("setLeaderRedirect", { deptCode: dept.code, toDeptCode: null, reason: reason.trim(), returnMoved });
      }
      const name = all.find((d) => d.code === toDeptCode)?.name;
      onDone(
        toDeptCode
          ? `${dept.name}의 승인 요청을 ${name}(으)로 보냅니다.${moveExisting ? " 대기 중이던 청구도 곧 넘어갑니다." : ""}`
          : `${dept.name}의 리다이렉트를 해제했습니다.${returnMoved ? " 넘어간 대기 건은 곧 원래 부장에게 돌아갑니다." : ""}`,
      );
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Stack gap="field">
      {leaderActive && (
        <Notice tone="warn">담당자가 있습니다. 리다이렉트하면 이 부서의 결재가 대상 부장에게 갑니다.</Notice>
      )}
      <Field label="대신 받을 부서 (처리할 수 있는 부장)" hint={targets.length === 0 ? "고를 수 있는 부서가 없습니다. 관리자에게 결재자 재지정을 요청해 주세요." : undefined}>
        <select value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">고르세요</option>
          {targets.map((t) => (
            <option key={t.code} value={t.code}>
              {t.name} · {t.leader?.holderName ?? t.leader?.accountId}
            </option>
          ))}
        </select>
      </Field>
      <Field label="사유 (5자 이상)">
        <input value={reason} maxLength={200} placeholder={leaderActive ? "예: 부장 해외 출장" : "예: 2027년 부장 미선출"} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <Field label="끝나는 날(이 날까지 위임)" optional hint={`비워 두면 직접 풀 때까지 이어집니다. 오늘부터 90일(${maxDay}) 안.`} error={endsOnBad ? "오늘부터 90일 안의 날짜를 골라 주세요." : undefined}>
        <input type="date" value={endsOn} min={today} max={maxDay} onChange={(e) => setEndsOn(e.target.value)} />
      </Field>
      <label className="row">
        <input type="checkbox" checked={moveExisting} onChange={(e) => setMoveExisting(e.target.checked)} />
        대기 중인 건도 넘기기
      </label>
      {!moveExisting && (
        <p className="muted">원래 부장에게 남은 건은 "처리 대기 (위임 중)"이 되어 리다이렉트가 풀릴 때까지 처리할 수 없습니다.</p>
      )}
      {dept.redirect && (
        <div className="card">
          <Stack gap="small">
            <strong>리다이렉트 해제</strong>
            <label className="row">
              <input type="checkbox" checked={returnMoved} onChange={(e) => setReturnMoved(e.target.checked)} />
              넘어간 대기 건 되돌리기
            </label>
            <p className="muted">켜면 이 리다이렉트로 넘어가 아직 부장 단계인 건을 원래 부장에게 돌려보냅니다. 원래 부장이 처리할 수 없으면 그대로 둡니다.</p>
          </Stack>
        </div>
      )}
      {err && <p className="error">{err}</p>}
      <div className="row">
        {dept.redirect && (
          <button className="btn danger" disabled={busy} onClick={() => void run(null)}>리다이렉트 해제</button>
        )}
        <span className="spacer" />
        <button
          className="btn primary"
          disabled={
            busy ||
            !to ||
            reason.trim().length < 5 ||
            endsOnBad ||
            (to === dept.redirect?.toDeptCode && (endsOn || null) === (dept.redirect?.endsOn ?? null))
          }
          onClick={() => void run(to)}
        >
          {busy ? "처리 중…" : "설정"}
        </button>
      </div>
    </Stack>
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
          <p className="muted">배정된 청구는 그대로 남습니다. 필요하면 리다이렉트를 설정해 주세요.</p>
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
