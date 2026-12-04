import { useEffect, useRef, useState, type ComponentType } from "react";
import { Link } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { call } from "../../lib/api";
import { Button, Notice, Sheet } from "../../ui";
import { formatCents, STAGE_LABEL, type WorkflowClaim } from "../workflow/format";
import {
  approvalNeedsRefresh, loadSignatureMode, pngDataUrl, signatureError,
  type ApprovalContact, type ApprovalReturnTarget, type ModeSettings, type PreparedApproval, type SignatureSource, type SignatureStage,
} from "./api";
import "./signature.css";

const UNAVAILABLE = "등록된 정보 없음";

export function ApproverContact({ contact }: { contact: ApprovalContact }) {
  return <dl className="signature-summary">
    <dt>결재자 이름</dt><dd>{contact.name ?? UNAVAILABLE}</dd>
    <dt>{contact.emailSource === "role" ? "직책 이메일" : contact.emailSource === "personal" ? "개인 이메일" : "이메일"}</dt><dd>{contact.email ?? UNAVAILABLE}</dd>
    <dt>전화번호</dt><dd>{contact.phone ?? UNAVAILABLE}</dd>
  </dl>;
}

export function ApprovalDialog({ claim, stage, isCurrentTurn, holder, returnTarget, onClose, onApproved }: {
  claim: WorkflowClaim;
  stage: SignatureStage;
  isCurrentTurn: boolean;
  holder: string;
  returnTarget: ApprovalReturnTarget | null;
  onClose: () => void;
  onApproved: (alreadyApproved: boolean) => void;
}) {
  const [settings, setSettings] = useState<ModeSettings | null>(null);
  const [prepared, setPrepared] = useState<PreparedApproval | null>(null);
  const [source, setSource] = useState<SignatureSource | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [commitUncertain, setCommitUncertain] = useState(false);
  const [reload, setReload] = useState(0);
  const [fieldsAttempt, setFieldsAttempt] = useState(0);
  const [fieldsModule, setFieldsModule] = useState<ComponentType<{ claimPath: string; returnTarget: ApprovalReturnTarget | null; disabled: boolean; onChoice: (source: SignatureSource | null) => void }> | null>(null);
  const [fieldsFailed, setFieldsFailed] = useState(false);
  const active = useRef(false);
  const base = { claimId: claim.id, round: claim.round, stage };
  const mode = settings?.mode;
  const outage = mode === "outage";
  const Fields = fieldsModule;
  useEffect(() => {
    let here = true;
    loadSignatureMode().then((value) => { if (here) setSettings(value); })
      .catch((e) => { if (here) setError(signatureError(e, "서명 승인 설정을 불러오지 못했습니다.")); });
    return () => { here = false; };
  }, [reload]);
  useEffect(() => {
    if (mode !== "required" || settings?.restoreHold) return;
    let here = true;
    import("./ApprovalSignatureFields").then(({ default: Component }) => {
      if (here) setFieldsModule(() => Component);
    }).catch(() => { if (here) setFieldsFailed(true); });
    return () => { here = false; };
  }, [mode, settings?.restoreHold, fieldsAttempt]);
  useEffect(() => {
    if (!outage || settings?.restoreHold || !isCurrentTurn) return;
    let here = true;
    let preparing = true;
    setBusy(true);
    active.current = true;
    call<PreparedApproval>("prepareUnsignedClaimApproval", { claimId: claim.id, round: claim.round, stage })
      .then((result) => { if (here) setPrepared(result); })
      .catch((e) => {
        if (!here) return;
        setError(signatureError(e, "승인을 준비하지 못했습니다. 다시 시도해 주세요."));
      })
      .finally(() => {
        preparing = false;
        if (here) { active.current = false; setBusy(false); }
      });
    return () => {
      here = false;
      if (preparing) { active.current = false; setBusy(false); }
    };
  }, [outage, settings?.restoreHold, isCurrentTurn, claim.id, claim.round, stage]);

  function reset() {
    setPrepared(null);
    setSource(null);
    setCommitUncertain(false);
    setSettings(null);
    setReload((n) => n + 1);
  }

  async function confirm() {
    if (active.current || !settings || settings.restoreHold) return;
    if (!isCurrentTurn && !commitUncertain) return;
    active.current = true;
    setBusy(true);
    setError("");
    const commit = !!prepared || mode === "legacy";
    try {
      if (commit) {
        const result = await call<{ alreadyApproved?: boolean }>("approveClaim", { ...base, operationId: prepared?.operationId });
        onApproved(!!result.alreadyApproved);
      } else {
        const result = outage
          ? await call<PreparedApproval>("prepareUnsignedClaimApproval", base)
          : await call<PreparedApproval>("prepareClaimApproval", { ...base, source });
        setPrepared(result);
      }
    } catch (e) {
      if (approvalNeedsRefresh(e)) {
        reset();
        setError(signatureError(e, "현재 청구 정보를 다시 확인해 주세요."));
      } else if (commit) {
        setCommitUncertain(!!prepared);
        setError("승인 결과를 확인하지 못했습니다. 다시 시도하면 같은 요청의 결과를 확인합니다. 진행 기록에서도 확인할 수 있습니다.");
      } else {
        setError(signatureError(e, "승인을 준비하지 못했습니다. 다시 시도해 주세요."));
      }
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  const confirmLabel = commitUncertain ? "승인 결과 다시 확인"
    : mode === "legacy" ? "승인하기"
    : outage ? (prepared ? "서명 없이 승인" : "승인 준비 다시 시도")
    : prepared ? "서명하고 승인" : "승인 내용 확인";
  const canConfirm = !!settings && !settings.restoreHold && (isCurrentTurn || commitUncertain) &&
    (mode !== "required" || !!prepared || !!source);

  return <Sheet open title={outage ? "서명 없이 승인" : "승인"} cancelLabel={mode === "legacy" ? "취소" : "닫기"} busy={busy}
    onCancel={onClose} onConfirm={() => void confirm()} confirmLabel={confirmLabel} confirmDisabled={!canConfirm}>
    <div className="stack">
      <dl className="signature-summary">
        <dt>청구 번호</dt><dd>{prepared?.claimNo ?? claim.claimNo} · {prepared?.round ?? claim.round}회차</dd>
        <dt>결재 단계</dt><dd>{STAGE_LABEL[prepared?.stage ?? stage]}</dd>
        <dt>위원회·부서</dt><dd>{prepared?.committeeName ?? claim.committeeName} / {prepared?.departmentName ?? claim.departmentName}</dd>
        <dt>영수증</dt><dd>{prepared?.receiptCount ?? claim.entries.length}장</dd>
        <dt>합계</dt><dd><strong>{formatCents(prepared?.totalCents ?? claim.totalCents)}</strong></dd>
        <dt>현재 담당자</dt><dd>{holder}</dd>
      </dl>
      {!settings && !error && <p role="status">승인 방식을 불러오는 중…</p>}
      {!settings && error && <Button variant="secondary" onClick={() => { setError(""); setReload((n) => n + 1); }}>설정 다시 불러오기</Button>}
      {settings?.restoreHold && <Notice tone="warn" live>자료 복원 검증 중입니다. 검증 뒤 다시 승인할 수 있습니다.</Notice>}
      {!isCurrentTurn && !commitUncertain && <Notice tone="warn" live>청구 상태가 변경되었습니다. 진행 기록을 확인해 주세요.</Notice>}
      {!!settings && !settings.restoreHold && isCurrentTurn && mode === "required" && !prepared &&
        (Fields ? <Fields claimPath={PATHS.approverClaim(claim.id)} returnTarget={returnTarget} disabled={busy} onChoice={setSource} /> : fieldsFailed ? <Notice tone="error" live>
          서명 입력을 불러오지 못했습니다.{" "}
          <Button variant="text" disabled={busy} onClick={() => { setFieldsFailed(false); setFieldsAttempt((n) => n + 1); }}>다시 시도</Button>
        </Notice> : <p role="status">서명 입력을 불러오는 중…</p>)}
      {prepared && <>
        <ApproverContact contact={prepared.contact} />
        {!busy && !commitUncertain && <Link to={PATHS.me} state={{ returnToApproval: PATHS.approverClaim(claim.id) }}>내 정보에서 변경</Link>}
        {prepared.pngBase64 && <img className="signature-preview" src={pngDataUrl(prepared.pngBase64)} alt="승인에 사용할 서명 미리보기" />}
        <p>{outage ? "서명 기능 장애로 서명 없이 승인합니다." : "이 청구를 본인 서명으로 승인합니다."} 다음 결재자와 재정부가 승인 당시의 이름·이메일·전화번호를 확인할 수 있습니다.</p>
        {!busy && !commitUncertain && !outage && <Button variant="secondary" onClick={() => { setPrepared(null); setSource(null); }}>서명 다시 선택</Button>}
      </>}
      {error && <Notice tone="error" live>{error}</Notice>}
    </div>
  </Sheet>;
}
