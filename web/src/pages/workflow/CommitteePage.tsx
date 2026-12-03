// /app/committee — 우리 위원회 부서 (design 6.3, 8.2): leader account status, set/clear approval redirect.
// Chairs see their committee; admins pick any committee. Below the table: redirect history (period, moved/routed
// counts, who set it) so load piling up on one leader can be noticed (6.3, 8.2 리다이렉트 이력).
import { useCallback, useEffect, useState } from "react";
import { StaffLayout } from "../../components/StaffLayout";
import { useSession } from "../../lib/session";
import { call } from "../../lib/api";
import { Modal } from "./Modal";
import { ACCOUNT_STATUS_LABEL } from "./adminApi";
import { fmtDate, fmtDateTime } from "./format";
import { FormGrid, PageTitle } from "../../ui";

interface DeptView {
  code: string;
  name: string;
  active: boolean;
  leader: { accountId: string; status: string; holderName: string | null; openAssignments: number } | null;
  redirect: { toDeptCode: string; toDeptName: string; toId: string; reason: string; setAt: number | null } | null;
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
  endKind: "changed" | "cleared" | "auto_cleared" | null;
  endedBy: { accountId: string; holderName: string | null } | "system" | null;
  endReason: string | null;
  current: boolean;
  movedCount: number;
  routedCount: number;
}

const END_LABEL: Record<string, string> = { changed: "대상 변경", cleared: "해제", auto_cleared: "부장 등록으로 자동 해제" };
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
                  {h.toDeptName ?? h.toDeptCode}
                  <div className="muted">{h.toId} (총 {load.get(h.toId) ?? 0}건)</div>
                </td>
                <td>
                  {fmtDate(h.setAt ?? 0)} ~ {h.current ? <span className="badge warn">진행 중</span> : h.endedAt ? fmtDate(h.endedAt) : "종료"}
                  {days !== null && <div className="muted">{days}일</div>}
                </td>
                <td>
                  {h.movedCount + h.routedCount}건
                  <div className="muted">대기 이동 {h.movedCount} · 새 청구 {h.routedCount}</div>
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

export default function CommitteePage() {
  const { account } = useSession();
  const isAdmin = account?.accountType === "admin";
  const [code, setCode] = useState<string>("");
  const [data, setData] = useState<Result | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [editing, setEditing] = useState<DeptView | null>(null);
  const [historyKey, setHistoryKey] = useState(0);

  const load = useCallback(() => {
    setErr(null);
    call<Result>("getCommitteeDepartments", isAdmin && code ? { committeeCode: code } : {})
      .then(setData)
      .catch((e) => setErr(e.message));
  }, [isAdmin, code]);
  useEffect(() => {
    if (account) load();
  }, [account, load]);

  return (
    <StaffLayout allow={["chair", "admin"]}>
      <main className="page">
        <PageTitle>우리 위원회 부서</PageTitle>
        {isAdmin && data && (
          <FormGrid className="wf-committee-pick">
          <div className="field">
            <label htmlFor="wf-committee">위원회</label>
            <select id="wf-committee" value={code} onChange={(e) => setCode(e.target.value)}>
              <option value="">고르세요</option>
              {data.committees.map((c) => (
                <option key={c.code} value={c.code}>{c.code}. {c.name}{c.active ? "" : " (사용 중지)"}</option>
              ))}
            </select>
          </div>
          </FormGrid>
        )}
        {err && <p className="error">{err}</p>}
        {msg && <p className="ok">{msg}</p>}
        {data?.committee && (
          <>
            <p className="muted">
              부장 계정이 사용 중이 아닌 부서로 온 승인 요청을 같은 위원회의 다른 부장에게 넘길 수 있습니다(리다이렉트). 새 부장이 등록을 마치면 자동으로 풀립니다.
            </p>
            <div className="ui-table-scroll table-wrap">
              <table className="table">
                <thead>
                  <tr>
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
                    return (
                      <tr key={d.code}>
                        <td>
                          {d.code} {d.name}
                          {!d.active && <span className="badge">사용 중지</span>}
                        </td>
                        <td>{d.leader?.accountId ?? "—"}</td>
                        <td>
                          <span className={`badge ${leaderActive ? "ok" : "warn"}`}>
                            {d.leader ? ACCOUNT_STATUS_LABEL[d.leader.status] ?? d.leader.status : "없음"}
                          </span>
                          {!leaderActive && d.leader && d.leader.openAssignments > 0 && !d.redirect && (
                            <div className="warn">대기 중인 청구 {d.leader.openAssignments}건</div>
                          )}
                        </td>
                        <td className="hide-phone">{d.leader?.holderName ?? ""}</td>
                        <td>
                          {d.redirect ? (
                            <>
                              → {d.redirect.toDeptName}
                              <div className="muted">{d.redirect.reason}{d.redirect.setAt ? ` · ${fmtDate(d.redirect.setAt)}` : ""}</div>
                            </>
                          ) : d.receivesFrom.length ? (
                            <span className="muted">{d.receivesFrom.map((r) => r.name).join(", ")}의 요청을 받는 중</span>
                          ) : (
                            <span className="muted">없음</span>
                          )}
                        </td>
                        <td>
                          {(d.redirect || (!leaderActive && d.active)) && (
                            <button className="btn" onClick={() => setEditing(d)}>
                              {d.redirect ? "변경·해제" : "리다이렉트 설정"}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <h2>리다이렉트 이력</h2>
            <p className="muted">기간마다 대신 받은 부장에게 넘어간 청구 수(대기 중이던 청구 이동 + 새로 들어온 청구)입니다.</p>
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
      </main>
    </StaffLayout>
  );
}

function RedirectForm({ dept, all, onDone }: { dept: DeptView; all: DeptView[]; onDone: (msg: string) => void }) {
  // Targets: other departments of the committee with an active leader that are not redirected themselves (6.3).
  const targets = all.filter((d) => d.code !== dept.code && d.active && d.leader?.status === "active" && !d.redirect);
  const [to, setTo] = useState(dept.redirect?.toDeptCode ?? "");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const leaderActive = dept.leader?.status === "active";

  async function run(toDeptCode: string | null) {
    setBusy(true);
    setErr(null);
    try {
      await call("setLeaderRedirect", { deptCode: dept.code, toDeptCode, reason: reason.trim() });
      onDone(
        toDeptCode
          ? `${dept.name}의 승인 요청을 ${all.find((d) => d.code === toDeptCode)?.name}(으)로 보냅니다. 대기 중이던 청구도 곧 넘어갑니다.`
          : `${dept.name}의 리다이렉트를 해제했습니다.`,
      );
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      {!leaderActive && (
        <>
          <div className="field">
            <label htmlFor="wf-to">대신 받을 부서 (사용 중인 부장)</label>
            <select id="wf-to" value={to} onChange={(e) => setTo(e.target.value)}>
              <option value="">고르세요</option>
              {targets.map((t) => (
                <option key={t.code} value={t.code}>
                  {t.name} · {t.leader?.holderName ?? t.leader?.accountId}
                </option>
              ))}
            </select>
            {targets.length === 0 && <span className="hint">고를 수 있는 부서가 없습니다. 관리자에게 결재자 재지정을 요청해 주세요.</span>}
          </div>
          <div className="field">
            <label htmlFor="wf-why">사유 (5자 이상)</label>
            <input id="wf-why" value={reason} maxLength={200} placeholder="예: 2027년 부장 미선출" onChange={(e) => setReason(e.target.value)} />
          </div>
        </>
      )}
      {err && <p className="error">{err}</p>}
      <div className="row">
        {dept.redirect && (
          <button className="btn danger" disabled={busy} onClick={() => void run(null)}>리다이렉트 해제</button>
        )}
        <span className="spacer" />
        {!leaderActive && (
          <button
            className="btn primary"
            disabled={busy || !to || reason.trim().length < 5 || to === dept.redirect?.toDeptCode}
            onClick={() => void run(to)}
          >
            {busy ? "처리 중…" : "설정"}
          </button>
        )}
      </div>
    </div>
  );
}
