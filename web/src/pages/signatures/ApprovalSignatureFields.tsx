import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { Button, Notice } from "../../ui";
import { loadSignatureLibrary, pngDataUrl, type ApprovalReturnTarget, type SignatureItem, type SignatureSource } from "./api";
import { SignatureCanvas } from "./SignatureCanvas";

export default function ApprovalSignatureFields({ claimPath, returnTarget, disabled, onChoice }: {
  claimPath: string;
  returnTarget: ApprovalReturnTarget | null;
  disabled: boolean;
  onChoice: (source: SignatureSource | null) => void;
}) {
  const [kind, setKind] = useState<"direct" | "saved" | null>(null);
  const [items, setItems] = useState<SignatureItem[] | null>(null);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    loadSignatureLibrary().then((result) => { if (active) setItems(result.items); })
      .catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [retry]);

  function choose(next: "direct" | "saved") {
    setKind(next);
    setSelected("");
    onChoice(null);
  }

  if (error) return <Notice tone="error" live>
    저장된 서명을 불러오지 못했습니다.{" "}
    <Button variant="text" onClick={() => { setError(false); setRetry((n) => n + 1); }} disabled={disabled}>다시 시도</Button>
  </Notice>;
  if (items === null) return <p role="status">저장된 서명을 불러오는 중…</p>;
  if (items.length === 0) return <div className="stack">
    <p>승인하려면 먼저 내 서명에 서명을 등록해 주세요.</p>
    {!disabled && <Link to={PATHS.me} state={{ returnToApproval: claimPath, registerForApproval: returnTarget, showSignatures: true }}>
      서명 등록하기
    </Link>}
  </div>;

  return <div className="stack">
    <fieldset className="signature-selection" disabled={disabled}>
      <legend>서명 방식</legend>
      <label><input type="radio" name="approval-signature-kind" checked={kind === "direct"} onChange={() => choose("direct")} />직접 서명</label>
      <label><input type="radio" name="approval-signature-kind" checked={kind === "saved"} onChange={() => choose("saved")} />저장된 서명 불러오기</label>
    </fieldset>
    {kind === "direct" && <>
      <p className="muted">이 서명은 이번 청구에만 사용됩니다.</p>
      <SignatureCanvas disabled={disabled} onChange={(pngBase64) => onChoice(pngBase64 ? { kind: "direct", pngBase64 } : null)} />
    </>}
    {kind === "saved" && <>
      <fieldset className="signature-selection" disabled={disabled}>
        <legend>사용할 서명 선택</legend>
        {items.map((item, index) => <label key={item.signatureId}>
          <input type="radio" name="approval-saved-signature" checked={selected === item.signatureId} onChange={() => {
            setSelected(item.signatureId);
            onChoice({ kind: "saved", signatureId: item.signatureId });
          }} />
          <span>{item.alias ?? `서명 ${index + 1}`}</span>
          <img className="signature-preview" src={pngDataUrl(item.pngBase64)} alt="" />
        </label>)}
      </fieldset>
      {!disabled && <Link to={PATHS.me} state={{ returnToApproval: claimPath, showSignatures: true }}>저장된 서명 관리</Link>}
    </>}
  </div>;
}
