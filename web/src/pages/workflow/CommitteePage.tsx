// /app/committee — 우리 위원회 부서 (design 6.3, 8.2): leader account status, set/clear approval redirect.
// Chairs see their committee; admins pick any committee.
import { useCallback, useEffect, useState } from "react";
import { StaffLayout } from "../../components/StaffLayout";
import { useSession } from "../../lib/session";
import { call } from "../../lib/api";
import { Modal } from "./Modal";
import { ACCOUNT_STATUS_LABEL } from "./adminApi";
import { fmtDate } from "./format";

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

export default function CommitteePage() {
  const { account } = useSession();
  const isAdmin = account?.accountType === "admin";
  const [code, setCode] = useState<string>("");
  const [data, setData] = useState<Result | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [editing, setEditing] = useState<DeptView | null>(null);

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
        <h1>우리 위원회 부서</h1>
        {isAdmin && data && (
          <div className="field" style={{ maxWidth: 360 }}>
            <label htmlFor="wf-committee">위원회</label>
            <select id="wf-committee" value={code} onChange={(e) => setCode(e.target.value)}>
              <option value="">고르세요</option>
              {data.committees.map((c) => (
                <option key={c.code} value={c.code}>{c.code}. {c.name}{c.active ? "" : " (사용 중지)"}</option>
              ))}
            </select>
          </div>
        )}
        {err && <p className="error">{err}</p>}
        {msg && <p className="ok">{msg}</p>}
        {data?.committee && (
          <>
            <p className="muted">
              부장 계정이 사용 중이 아닌 부서로 온 승인 요청을 같은 위원회의 다른 부장에게 넘길 수 있습니다(리다이렉트). 새 부장이 등록을 마치면 자동으로 풀립니다.
            </p>
            <div className="table-wrap">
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
