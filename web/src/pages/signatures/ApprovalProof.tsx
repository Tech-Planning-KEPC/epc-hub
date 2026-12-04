import { useEffect, useRef, useState } from "react";
import { Button, Notice, Sheet } from "../../ui";
import { ApproverContact } from "./ApprovalDialog";
import { getApprovalProof, pngDataUrl, type ApprovalProof, type ProofTarget } from "./api";
import "./signature.css";

export function ProofLabel({ proof }: { proof: ApprovalProof }) {
  if (proof.status === "deleted") return <>
    {proof.wasOutage && <span>서명 기능 장애 중 승인 · </span>}
    <span>계정 초기화로 서명·연락처 삭제됨</span>
  </>;
  if (proof.status === "outage") return <span>서명 기능 장애 중 승인</span>;
  if (proof.status === "signed") return <span>서명 있음</span>;
  return null;
}

export function StaffApprovalProof({ target }: { target: ProofTarget }) {
  const [proof, setProof] = useState<ApprovalProof | null>(null);
  const [action, setAction] = useState<"image" | "contact" | null>(null);
  const [material, setMaterial] = useState<ApprovalProof | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const lastRequest = useRef(0);
  const { claimId, round, restoreNo, stage } = target;
  useEffect(() => {
    let here = true;
    let gate = 0;
    const readStatus = () => {
      const current = ++gate;
      lastRequest.current++;
      setAction(null);
      setMaterial(null);
      setProof(null);
      if (document.visibilityState === "hidden") return;
      getApprovalProof({ claimId, round, restoreNo, stage }, "status")
        .then((result) => { if (here && current === gate) setProof(result); })
        .catch(() => { if (here && current === gate) setProof({ status: "unavailable" }); });
    };
    readStatus();
    document.addEventListener("visibilitychange", readStatus);
    return () => {
      here = false;
      lastRequest.current++;
      document.removeEventListener("visibilitychange", readStatus);
    };
  }, [claimId, round, restoreNo, stage, retry]);

  function close() {
    lastRequest.current++;
    setAction(null);
    setMaterial(null);
    setFailed(false);
  }
  async function open(kind: "image" | "contact") {
    const request = ++lastRequest.current;
    setAction(kind);
    setMaterial(null);
    setFailed(false);
    try {
      const result = await getApprovalProof(target, kind);
      if (request === lastRequest.current) setMaterial(result);
    } catch {
      if (request === lastRequest.current) setFailed(true);
    }
  }
  if (!proof || proof.status === "legacy" || proof.status === "unavailable") return null;
  const available = proof.allowed && (proof.status === "signed" || proof.status === "outage");
  const unavailable = failed || material?.status === "unavailable" || (material?.status === "signed" && action === "image" && !material.pngBase64);
  return <div className="signature-actions">
    <ProofLabel proof={proof} />
    {available && proof.status === "signed" && <Button variant="text" onClick={() => void open("image")}>서명 보기</Button>}
    {available && <Button variant="text" onClick={() => void open("contact")}>결재자 연락처</Button>}
    <Sheet open={!!action} title={action === "image" ? "승인 서명" : "결재자 연락처"} onCancel={close}>
      <div className="stack">
        {!material && !failed && <p role="status">승인 자료를 불러오는 중…</p>}
        {unavailable && <Notice tone="warn" live>
          {action === "image" ? "승인 서명 이미지를 불러올 수 없습니다." : "결재자 연락처를 불러올 수 없습니다."}{" "}
          <Button variant="text" onClick={() => setRetry((i) => i + 1)}>승인 자료 다시 확인</Button>
        </Notice>}
        {!!material && <ProofLabel proof={material} />}
        {!failed && action === "image" && material?.pngBase64 && <img className="signature-preview"
          src={pngDataUrl(material.pngBase64)} alt="승인 당시 서명" onError={() => setFailed(true)} />}
        {action === "contact" && material?.contact && <ApproverContact contact={material.contact} />}
      </div>
    </Sheet>
  </div>;
}

export type PrintProof = { loading: boolean; status?: ApprovalProof; image?: string; imageFailed?: boolean };

export function usePrintProof(target: ProofTarget, enabled: boolean, refreshVersion: number): PrintProof {
  const { claimId, round, restoreNo, stage } = target;
  const key = `${claimId}:${round}:${restoreNo}:${stage}:${refreshVersion}`;
  const [view, setView] = useState<{ key: string; value: PrintProof } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let gate = 0;
    const request = { claimId, round, restoreNo, stage };
    const refresh = async () => {
      const current = ++gate;
      const hidden = document.visibilityState === "hidden";
      setView({ key, value: { loading: !hidden } });
      if (hidden) return;
      const result: PrintProof = { loading: false };
      try {
        const status = await getApprovalProof(request, "status");
        if (!active || gate !== current) return;
        result.status = status;
        if (status.status === "signed" && status.allowed) {
          try {
            const proof = await getApprovalProof(request, "image");
            if (proof.status === "deleted" || proof.status === "outage") result.status = proof;
            else if (proof.pngBase64 && active && gate === current) {
              const image = new Image();
              const url = pngDataUrl(proof.pngBase64);
              image.src = url;
              await image.decode();
              result.image = url;
            } else result.imageFailed = true;
          } catch {
            result.imageFailed = true;
          }
        }
      } catch {
        result.imageFailed = true;
      }
      if (active && gate === current) setView({ key, value: result });
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [claimId, round, restoreNo, stage, enabled, key]);
  if (!enabled) return { loading: false };
  return view?.key === key ? view.value : { loading: true };
}

export function PrintApprovalProof({ value }: { value: PrintProof }) {
  if (value.loading) return <div className="pr-esign no-print">서명 정보 준비 중…</div>;
  return <>
    {!!value.status && <div className="pr-esign"><ProofLabel proof={value.status} /></div>}
    {value.image && <img className="signature-preview" src={value.image} alt="승인 당시 서명" />}
    {value.imageFailed && <div className="pr-esign">승인 서명 이미지를 불러오지 못했습니다.</div>}
  </>;
}
