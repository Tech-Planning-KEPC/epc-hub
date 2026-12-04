// Approve / reject buttons for the assignee (design 8.2): bottom bar on phones, above the detail on computers.
import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { doc, getDocFromServer } from "firebase/firestore";
import { PATHS } from "@shared/urls";
import { call } from "../../lib/api";
import { firestore } from "../../lib/firebaseFirestore";
import type { MyAccount } from "../../lib/session";
import { BottomBar, Button, Field, Notice, Sheet } from "../../ui";
import { formatCents, type WorkflowClaim } from "./format";
import { ApprovalDialog } from "../signatures/ApprovalDialog";
import { approvalReturnTarget, checkApprovalReturn, loadSignatureMode, signatureError, type ModeSettings } from "../signatures/api";

/** Whether this account acts on the claim now (same test as the server's, which is authoritative). */
export function isMyTurn(c: WorkflowClaim, me: MyAccount): boolean {
  const a = c.assignee;
  if (!a || a.role === "admin_queue") return false;
  if (c.status === "finance_review") return me.accountType === "finance" && a.stage === "finance";
  if (c.status === "dept_review" || c.status === "chair_review") return a.accountId === me.accountId;
  return false;
}

export function ClaimActions({ claim, me, canAct }: { claim: WorkflowClaim; me: MyAccount; canAct: boolean }) {
  const [mode, setMode] = useState<"approve" | "reject" | null>(null);
  const [opened, setOpened] = useState<WorkflowClaim | null>(null);
  const [approvalSettings, setApprovalSettings] = useState<ModeSettings | null>(null);
  const [modeRefresh, setModeRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const nav = useNavigate();
  const location = useLocation();
  const resume = location.state?.resumeSignatureApproval;
  const [resumeMessage, setResumeMessage] = useState("");
  const stage = opened?.assignee?.stage;
  const base = { claimId: claim.id, stage, round: opened?.round };
  const isCurrentTurn = canAct && stage === claim.assignee?.stage && opened?.round === claim.round &&
    opened?.restoreNo === claim.restoreNo && opened?.assignmentVersion === claim.assignmentVersion;
  const returnTarget = opened && (stage === "dept" || stage === "chair") ? approvalReturnTarget({
    claimId: opened.id, stage, round: opened.round, restoreNo: opened.restoreNo ?? 0,
    assignmentVersion: opened.assignmentVersion ?? 0, accountId: me.accountId, holderRound: me.holderRound,
  }) : null;
  const held = claim.assignee?.stage !== "finance" && !!approvalSettings?.restoreHold;
  useEffect(() => {
    if (!canAct || claim.assignee?.stage === "finance") return;
    let active = true;
    loadSignatureMode().then((r) => { if (active) setApprovalSettings(r); }).catch(() => {});
    return () => { active = false; };
  }, [canAct, claim.assignee?.stage, mode, modeRefresh]);
  useEffect(() => {
    if (resume === undefined) return;
    let active = true;
    const clearReturn = () => nav(PATHS.approverClaim(claim.id), { replace: true, state: null });
    const target = approvalReturnTarget(resume);
    const changed = "청구 상태나 담당자가 변경되었습니다. 현재 내용을 확인해 주세요.";
    if (!target || target.claimId !== claim.id || target.accountId !== me.accountId || target.holderRound !== me.holderRound) {
      setResumeMessage(changed);
      clearReturn();
      return;
    }
    setResumeMessage("");
    void Promise.all([checkApprovalReturn(target), getDocFromServer(doc(firestore, "claims", claim.id))])
      .then(([settings, snap]) => {
        if (!active) return;
        const fresh = snap.data() as Omit<WorkflowClaim, "id"> | undefined;
        if (!fresh || settings.mode !== "required" || settings.restoreHold ||
          fresh.round !== target.round || (fresh.restoreNo ?? 0) !== target.restoreNo ||
          (fresh.assignmentVersion ?? 0) !== target.assignmentVersion ||
          fresh.assignee?.stage !== target.stage || fresh.assignee.accountId !== target.accountId) {
          setResumeMessage(changed);
          return;
        }
        setApprovalSettings(settings);
        setOpened({ ...fresh, id: snap.id });
        setErr(null);
        setMode("approve");
      })
      .catch((error) => { if (active) setResumeMessage(signatureError(error, changed)); })
      .finally(() => { if (active) clearReturn(); });
    return () => { active = false; };
  }, [resume, claim.id, me.accountId, me.holderRound, nav]);
  const close = () => { setMode(null); setOpened(null); };
  const approved = (already: boolean) => {
    close();
    nav(PATHS.approverQueue, { state: { flash: `${claim.claimNo} ${already ? "이미 승인되었습니다." : "승인했습니다."}` } });
  };

  async function run(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      close();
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
      {resume !== undefined && <p role="status">현재 청구와 결재 권한을 확인 중입니다.</p>}
      {resumeMessage && <Notice tone="warn" live>{resumeMessage}</Notice>}
      {canAct && held && <Notice tone="warn" live>
        자료 복원 검증 중입니다. 검증 뒤 다시 승인할 수 있습니다.{" "}
        <Button variant="text" onClick={() => setModeRefresh((n) => n + 1)}>설정 다시 확인</Button>
      </Notice>}
      {canAct && <BottomBar className="wf-detail-actions" summary={<>합계 <strong>{formatCents(claim.totalCents)}</strong></>}>
        <Button variant="danger" disabled={resume !== undefined} onClick={() => { setOpened(claim); setMode("reject"); setErr(null); }}>반려</Button>
        <Button variant="primary" block={false} disabled={held || resume !== undefined} onClick={() => { setOpened(claim); setMode("approve"); setErr(null); }}>
          {claim.assignee?.stage !== "finance" && approvalSettings?.mode === "outage" ? "서명 없이 승인" : "승인"}
        </Button>
      </BottomBar>}
      {mode === "approve" && opened && (stage === "dept" || stage === "chair") && (
        <ApprovalDialog claim={opened} stage={stage} isCurrentTurn={isCurrentTurn} holder={me.holderName ?? me.label} returnTarget={returnTarget}
          onClose={close} onApproved={approved} />
      )}
      <Sheet
        open={mode === "approve" && stage === "finance"}
        title="승인"
        confirmLabel="승인하기"
        busy={busy}
        onCancel={() => !busy && close()}
        onConfirm={() => run(() => call("approveClaim", base), `${claim.claimNo} 승인했습니다.`)}
      >
        <p style={{ margin: 0 }}>
          영수증 {claim.entries.length}장, 합계 <strong>{formatCents(claim.totalCents)}</strong>를 승인합니다.
          <br />처리자: {me.holderName ?? me.label}
        </p>
        {err && <Notice tone="error" live className="wf-mt">{err}</Notice>}
      </Sheet>
      {mode === "reject" && opened && <RejectDialog claim={opened} onClose={close} />}
    </>
  );
}

/** Reject dialog opened from the claim's approval actions. */
function RejectDialog({ claim, onClose }: { claim: WorkflowClaim; onClose: () => void }) {
  const [reason, setReason] = useState("");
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
