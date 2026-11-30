// Admin tools on the claim detail: reassign the current approver (6.1) and restore a cancelled claim (6.6).
import { useEffect, useState } from "react";
import { call } from "../../lib/api";
import { LIMITS } from "@shared/constants";
import { Modal } from "./Modal";
import type { AdminQueueResult, QueueItem, TargetView } from "./adminApi";
import { STAGE_LABEL, fmtDateTime, type WorkflowClaim } from "./format";

export function ReassignForm({ item, onDone }: { item: QueueItem; onDone: (msg: string) => void }) {
  const [to, setTo] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!item.targets.length) {
    return <p className="warn">재지정할 수 있는 사용 중인 계정이 없습니다 (처리자 없음).</p>;
  }
  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      await call("adminReassign", { claimId: item.claimId, toAccountId: to, reason: reason.trim(), stage: item.stage });
      onDone(`${item.claimNo} 담당을 ${to}(으)로 재지정했습니다.`);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack">
      <div className="field">
        <label>새 담당 계정 ({item.stage ? STAGE_LABEL[item.stage] : ""} 단계)</label>
        <select value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">고르세요</option>
          {item.targets.map((t: TargetView) => (
            <option key={t.accountId} value={t.accountId}>
              {t.label} ({t.accountId}){t.holderName ? ` · ${t.holderName}` : ""}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label>사유 (5자 이상)</label>
        <input value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
      </div>
      {err && <p className="error">{err}</p>}
      <button className="btn primary" disabled={busy || !to || reason.trim().length < 5} onClick={submit}>
        {busy ? "처리 중…" : "재지정"}
      </button>
    </div>
  );
}

export function AdminClaimTools({ claim }: { claim: WorkflowClaim }) {
  const [item, setItem] = useState<QueueItem | null>(null);
  const [open, setOpen] = useState<"reassign" | "restore" | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const reassignable = claim.status === "dept_review" || claim.status === "chair_review";
  useEffect(() => {
    if (!reassignable) return;
    call<AdminQueueResult>("listAdminQueue", { claimId: claim.id })
      .then((r) => setItem(r.item ?? null))
      .catch(() => setItem(null));
  }, [claim.id, claim.assignee?.accountId, reassignable]);

  const cancelledAt = claim.cancelled?.at?.toMillis?.() ?? 0;
  const restoreUntil = cancelledAt + 30 * 86_400_000;
  const canRestore = claim.status === "cancelled" && Date.now() <= restoreUntil && (claim.restoreNo ?? 0) < 1;

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>관리자 작업</h3>
      {msg && <p className="ok">{msg}</p>}
      {reassignable && (
        <button className="btn" onClick={() => setOpen("reassign")} disabled={!item}>결재자 재지정</button>
      )}
      {claim.status === "cancelled" &&
        (canRestore ? (
          <div className="stack">
            <p className="muted">
              {fmtDateTime(restoreUntil)}까지 한 번 복구할 수 있습니다. 복구하면 반려 상태로 돌아가고 청구인에게 새 수정·취소 링크가 갑니다.
              {claim.round >= LIMITS.maxRounds && " 10회차까지 반려된 청구라 복구해도 취소만 할 수 있습니다."}
            </p>
            <button className="btn" onClick={() => setOpen("restore")}>취소 복구</button>
          </div>
        ) : (
          <p className="muted">
            {(claim.restoreNo ?? 0) >= 1 ? "이미 한 번 복구한 청구입니다." : "취소 후 30일이 지나 복구할 수 없습니다."}
          </p>
        ))}
      {!reassignable && claim.status !== "cancelled" && <p className="muted">이 단계에서는 관리자 작업이 없습니다.</p>}
      {open === "reassign" && item && (
        <Modal title="결재자 재지정" onClose={() => setOpen(null)}>
          <ReassignForm item={item} onDone={(m) => { setMsg(m); setOpen(null); }} />
        </Modal>
      )}
      {open === "restore" && (
        <Modal title="취소 복구" onClose={() => setOpen(null)}>
          <RestoreForm claimId={claim.id} onDone={(m) => { setMsg(m); setOpen(null); }} />
        </Modal>
      )}
    </div>
  );
}

function RestoreForm({ claimId, onDone }: { claimId: string; onDone: (m: string) => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="stack">
      <div className="field">
        <label>복구 사유 (5자 이상)</label>
        <input value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} autoFocus />
      </div>
      {err && <p className="error">{err}</p>}
      <button
        className="btn primary"
        disabled={busy || reason.trim().length < 5}
        onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await call("adminRestoreCancelledClaim", { claimId, reason: reason.trim() });
            onDone("복구했습니다. 청구인에게 새 링크가 발송됩니다.");
          } catch (e: any) {
            setErr(e.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "처리 중…" : "복구하기"}
      </button>
    </div>
  );
}
