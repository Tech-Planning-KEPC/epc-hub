// Approve / reject buttons for the assignee (design 8.2): bottom bar on phones, above the detail on computers.
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { call } from "../../lib/api";
import type { MyAccount } from "../../lib/session";
import { BottomBar, Button, Field, Notice, Sheet } from "../../ui";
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
      {/* Phones: fixed bottom bar above the tab bar; larger screens: at the content end, right (8.3.4 ⑫). */}
      <BottomBar className="wf-detail-actions" summary={<>합계 <strong>{formatCents(claim.totalCents)}</strong></>}>
        <Button variant="danger" onClick={() => { setMode("reject"); setErr(null); }}>반려</Button>
        <Button variant="primary" block={false} onClick={() => { setMode("approve"); setErr(null); }}>승인</Button>
      </BottomBar>
      <Sheet
        open={mode === "approve"}
        title="승인"
        confirmLabel="승인하기"
        busy={busy}
        onCancel={() => !busy && setMode(null)}
        onConfirm={() => run(() => call("approveClaim", base), `${claim.claimNo} 승인했습니다.`)}
      >
        <p style={{ margin: 0 }}>
          영수증 {claim.entries.length}장, 합계 <strong>{formatCents(claim.totalCents)}</strong>를 승인합니다.
          <br />처리자: {me.holderName ?? me.label}
        </p>
        {err && <Notice tone="error" live className="wf-mt">{err}</Notice>}
      </Sheet>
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
    <Sheet
      open
      title="반려"
      destructive
      confirmLabel="반려하기"
      busy={busy}
      confirmDisabled={trimmed.length < 5}
      initialFocusId="wf-reason"
      onCancel={() => !busy && onClose()}
      onConfirm={() => void reject()}
    >
      <Field label="반려 사유 (5자 이상)" hint={`청구인에게 메일로 전달됩니다. ${trimmed.length}/200`}>
        <textarea id="wf-reason" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
      </Field>
      {err && <Notice tone="error" live>{err}</Notice>}
    </Sheet>
  );
}
