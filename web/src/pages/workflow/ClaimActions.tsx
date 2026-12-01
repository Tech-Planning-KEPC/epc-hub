// Approve / reject buttons for the assignee (design 8.2): bottom bar on phones, above the detail on computers.
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { call } from "../../lib/api";
import type { MyAccount } from "../../lib/session";
import { Modal } from "./Modal";
import { formatCents, type WorkflowClaim } from "./format";

/** Whether this account acts on the claim now (same test as the server's, which is authoritative). */
export function isMyTurn(c: WorkflowClaim, me: MyAccount): boolean {
  const a = c.assignee;
  if (!a || a.role === "admin_queue") return false;
  if (c.status === "finance_review") return me.accountType === "finance" && a.stage === "finance";
  if (c.status === "dept_review" || c.status === "chair_review") return a.accountId === me.accountId;
  return false;
}

export function ClaimActions({ claim, me }: { claim: WorkflowClaim; me: MyAccount }) {
  const [mode, setMode] = useState<"approve" | "reject" | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const nav = useNavigate();
  const stage = claim.assignee!.stage;
  const base = { claimId: claim.id, stage, round: claim.round };

  async function run(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      setMode(null);
      nav(PATHS.approverQueue, { state: { flash: done } });
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="action-bar wf-detail-actions">
        <button className="btn danger" onClick={() => { setMode("reject"); setErr(null); }}>반려</button>
        <button className="btn primary" onClick={() => { setMode("approve"); setErr(null); }}>승인</button>
      </div>
      {mode === "approve" && (
        <Modal title="승인" onClose={() => setMode(null)}>
          <p>
            영수증 {claim.entries.length}장, 합계 <strong>{formatCents(claim.totalCents)}</strong>를 승인합니다.
            <br />처리자: {me.holderName ?? me.label}
          </p>
          {err && <p className="error">{err}</p>}
          <div className="row">
            <span className="spacer" />
            <button className="btn" onClick={() => setMode(null)} disabled={busy}>취소</button>
            <button className="btn primary" disabled={busy} onClick={() => run(() => call("approveClaim", base), `${claim.claimNo} 승인했습니다.`)}>
              {busy ? "처리 중…" : "승인하기"}
            </button>
          </div>
        </Modal>
      )}
      {mode === "reject" && <RejectDialog claim={claim} onClose={() => setMode(null)} />}
    </>
  );
}

/**
 * Reject dialog (existing rejectClaim; reason 5+ chars). Also opened from the side-by-side comparison with a
 * prefilled reason (8.2): only the current stage's assignee ever gets here (isMyTurn).
 */
export function RejectDialog({ claim, initialReason = "", onClose }: { claim: WorkflowClaim; initialReason?: string; onClose: () => void }) {
  const [reason, setReason] = useState(initialReason);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const nav = useNavigate();
  const trimmed = reason.trim();
  async function reject() {
    setBusy(true);
    setErr(null);
    try {
      await call("rejectClaim", { claimId: claim.id, stage: claim.assignee!.stage, round: claim.round, reason: trimmed });
      onClose();
      nav(PATHS.approverQueue, { state: { flash: `${claim.claimNo} 반려했습니다.` } });
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="반려" onClose={onClose}>
      <div className="field">
        <label htmlFor="wf-reason">반려 사유 (5자 이상)</label>
        <textarea id="wf-reason" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} autoFocus />
        <span className="hint">청구인에게 메일로 전달됩니다. {trimmed.length}/200</span>
      </div>
      {err && <p className="error">{err}</p>}
      <div className="row">
        <span className="spacer" />
        <button className="btn" onClick={onClose} disabled={busy}>취소</button>
        <button className="btn danger" disabled={busy || trimmed.length < 5} onClick={reject}>
          {busy ? "처리 중…" : "반려하기"}
        </button>
      </div>
    </Modal>
  );
}
