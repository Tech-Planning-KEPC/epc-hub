// Admin tools on the claim detail: reassign the current approver (6.1), restore a cancelled claim (6.6), and
// invalidate the claimant's links when a leak is suspected (10.3 linkVersion bump).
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
  const [open, setOpen] = useState<"reassign" | "restore" | "rotate" | null>(null);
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
      <div className="stack" style={{ marginTop: "0.75rem" }}>
        <p className="muted">
          청구인 링크가 다른 사람에게 넘어간 것 같으면, 지금까지 보낸 링크(보기·수정·취소·디파짓 완료)를 모두 못 쓰게 하고 새 링크를 보낼 수 있습니다.
        </p>
        <div>
          <button className="btn" onClick={() => setOpen("rotate")}>청구인 링크 재발급</button>
        </div>
      </div>
      {open === "reassign" && item && (
        <Modal title="결재자 재지정" onClose={() => setOpen(null)}>
          <ReassignForm item={item} onDone={(m) => { setMsg(m); setOpen(null); }} />
        </Modal>
      )}
      {open === "rotate" && (
        <Modal title="청구인 링크 재발급" onClose={() => setOpen(null)}>
          <RotateLinksForm claimId={claim.id} onDone={(m) => { setMsg(m); setOpen(null); }} />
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

function RotateLinksForm({ claimId, onDone }: { claimId: string; onDone: (m: string) => void }) {
  const [reason, setReason] = useState("");
  const [sendLinks, setSendLinks] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="stack">
      <p>이전에 보낸 청구인 링크는 모두 바로 쓸 수 없게 됩니다. 되돌릴 수 없습니다.</p>
      <div className="field">
        <label htmlFor="wf-rotate-why">사유 (5자 이상)</label>
        <input
          id="wf-rotate-why"
          value={reason}
          maxLength={200}
          placeholder="예: 청구인이 링크가 전달되었다고 알려 옴"
          onChange={(e) => setReason(e.target.value)}
          autoFocus
        />
      </div>
      <label className="row">
        <input type="checkbox" checked={sendLinks} onChange={(e) => setSendLinks(e.target.checked)} />
        청구인 이메일로 새 링크 보내기
      </label>
      {err && <p className="error">{err}</p>}
      <button
        className="btn primary"
        disabled={busy || reason.trim().length < 5}
        onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await call<{ linkVersion: number; mailed: boolean }>("adminRotateClaimLinks", {
              claimId,
              reason: reason.trim(),
              sendLinks,
            });
            onDone(r.mailed ? "이전 링크를 무효로 하고 청구인에게 새 링크를 보냅니다." : "이전 링크를 무효로 했습니다.");
          } catch (e: any) {
            setErr(e.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "처리 중…" : "재발급"}
      </button>
    </div>
  );
}
