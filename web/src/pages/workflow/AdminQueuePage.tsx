// /admin/queue — 관리자 대기열 (Q25) and "처리자 없음" (design 6.1, 6.7, 8.2): reassign, reject after 7 days.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { StaffLayout } from "../../components/StaffLayout";
import { call } from "../../lib/api";
import { Modal } from "./Modal";
import { ReassignForm } from "./AdminClaimTools";
import { ACCOUNT_STATUS_LABEL, type AdminQueueResult, type QueueItem } from "./adminApi";
import { STAGE_LABEL, STATUS_LABEL, fmtDate, fmtDateTime, formatCents } from "./format";
import type { ClaimStatus } from "@shared/constants";
import { PageTitle } from "../../ui";

export default function AdminQueuePage() {
  const [data, setData] = useState<AdminQueueResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ kind: "reassign" | "reject"; item: QueueItem } | null>(null);

  const load = useCallback(() => {
    setErr(null);
    call<AdminQueueResult>("listAdminQueue", {}).then(setData).catch((e) => setErr(e.message));
  }, []);
  useEffect(load, [load]);
  const done = (m: string) => {
    setDialog(null);
    setMsg(m);
    load();
  };

  const noFinance = data && (data.finance?.activeAccounts ?? 0) === 0 && (data.finance?.openWork ?? 0) > 0;
  return (
    <StaffLayout allow={["admin"]}>
      <main className="page">
        <PageTitle>관리자 대기열</PageTitle>
        {err && <p className="error">{err}</p>}
        {msg && <p className="ok">{msg}</p>}
        {noFinance && (
          <p className="card error">
            재정부 처리자 없음: 사용 중인 재정부 계정이 없는데 재정부 단계 청구 {data!.finance!.openWork}건이 기다리고 있습니다. 다른 재정부 계정을 개통해 주세요.
          </p>
        )}
        <h2>위원장 단계 재지정 대기 ({data?.queue?.length ?? 0}건)</h2>
        <p className="muted">
          부장이 없는 위원회에서 위원장 계정이 부장 단계를 대신 승인한 청구입니다. 같은 계정이 두 번 승인할 수 없으니 다른 위원회 위원장 계정에 재지정해 주세요.
          7일이 지나도 재지정할 수 없으면 사유를 적고 반려할 수 있습니다.
        </p>
        <QueueTable items={data?.queue} onAction={(kind, item) => setDialog({ kind, item })} showReject />
        <h2>처리자 없음 ({data?.noHandler?.length ?? 0}건)</h2>
        <p className="muted">담당 계정이 사용 중이 아니거나 재지정할 계정이 없는 청구입니다.</p>
        <QueueTable items={data?.noHandler} onAction={(kind, item) => setDialog({ kind, item })} />
        {dialog?.kind === "reassign" && (
          <Modal title={`${dialog.item.claimNo} 결재자 재지정`} onClose={() => setDialog(null)}>
            <ReassignForm item={dialog.item} onDone={done} />
          </Modal>
        )}
        {dialog?.kind === "reject" && (
          <Modal title={`${dialog.item.claimNo} 반려`} onClose={() => setDialog(null)}>
            <RejectQueuedForm item={dialog.item} onDone={done} />
          </Modal>
        )}
      </main>
    </StaffLayout>
  );
}

function QueueTable({
  items,
  onAction,
  showReject,
}: {
  items: QueueItem[] | undefined;
  onAction: (kind: "reassign" | "reject", item: QueueItem) => void;
  showReject?: boolean;
}) {
  if (!items) return <p className="muted">불러오는 중…</p>;
  if (!items.length) return <p className="muted">없습니다.</p>;
  return (
    <div className="ui-table-scroll table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>청구</th>
            <th>분류</th>
            <th className="num">합계</th>
            <th>단계·담당</th>
            <th className="hide-phone">대기 시작</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.claimId}>
              <td>
                <Link to={PATHS.approverClaim(i.claimId)}>{i.claimNo}</Link>
                <div className="muted">{STATUS_LABEL[i.status as ClaimStatus] ?? i.status}</div>
              </td>
              <td>{i.committeeName} / {i.departmentName}</td>
              <td className="num">{formatCents(i.totalCents)}</td>
              <td>
                {i.stage ? STAGE_LABEL[i.stage] : ""}
                {i.inAdminQueue ? " · 관리자 대기열" : i.assignee?.accountId ? ` · ${i.assignee.accountId}` : ""}
                {i.assignee?.accountStatus && i.assignee.accountStatus !== "active" && (
                  <span className="badge warn">{ACCOUNT_STATUS_LABEL[i.assignee.accountStatus] ?? i.assignee.accountStatus}</span>
                )}
                {i.targets.length === 0 && <div className="error">재지정할 계정 없음</div>}
              </td>
              <td className="hide-phone">{fmtDate(i.assignee?.since ?? i.submittedAt ?? 0)}</td>
              <td>
                <div className="row">
                  <button className="btn" disabled={!i.targets.length} onClick={() => onAction("reassign", i)}>재지정</button>
                  {showReject && i.inAdminQueue && (
                    <button
                      className="btn danger"
                      disabled={!i.canReject}
                      title={i.rejectableAt && !i.canReject ? `${fmtDateTime(i.rejectableAt)}부터 반려할 수 있습니다` : undefined}
                      onClick={() => onAction("reject", i)}
                    >
                      반려
                    </button>
                  )}
                </div>
                {showReject && i.inAdminQueue && !i.canReject && i.rejectableAt && (
                  <div className="muted">{fmtDate(i.rejectableAt)}부터 반려 가능</div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RejectQueuedForm({ item, onDone }: { item: QueueItem; onDone: (m: string) => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="stack">
      <p>청구인에게 반려 메일이 가고, 부장 단계를 처리한 계정이 참조로 받습니다. 청구인은 고쳐서 다시 제출할 수 있습니다.</p>
      <div className="field">
        <label htmlFor="wf-qr">반려 사유 (5자 이상)</label>
        <textarea id="wf-qr" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
      </div>
      {err && <p className="error">{err}</p>}
      <button
        className="btn danger"
        disabled={busy || reason.trim().length < 5}
        onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await call("adminRejectQueued", { claimId: item.claimId, stage: "chair", round: item.round, reason: reason.trim() });
            onDone(`${item.claimNo} 반려했습니다.`);
          } catch (e: any) {
            setErr(e.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "처리 중…" : "반려하기"}
      </button>
    </div>
  );
}
