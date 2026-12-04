import { useEffect, useState } from "react";
import { StaffLayout } from "../../components/StaffLayout";
import { call } from "../../lib/api";
import { Button, Field, Notice, PageTitle, Section, Sheet } from "../../ui";
import { useReauth } from "../mail/Reauth";
import { loadSignatureMode, signatureError, type ModeSettings } from "./api";

const modes = { legacy: "미적용", required: "필수", outage: "장애 승인 허용" } as const;

function SignatureModeSettings() {
  const [settings, setSettings] = useState<ModeSettings | null>(null);
  const [target, setTarget] = useState<"required" | "outage" | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const { run, dialog } = useReauth();
  useEffect(() => {
    let active = true;
    loadSignatureMode().then((r) => { if (active) setSettings(r); })
      .catch((e) => { if (active) setError(signatureError(e, "승인 서명 설정을 불러오지 못했습니다.")); });
    return () => { active = false; };
  }, []);

  async function setMode() {
    if (!settings || !target || busy) return;
    setError("");
    setBusy(true);
    try {
      const next = await run(() => call<ModeSettings>("setClaimApprovalMode", {
        mode: target,
        expectedGeneration: settings.generation,
        reason: reason.trim(),
      }));
      setSettings(next);
      setMessage(`승인 방식을 ${modes[next.mode]} 상태로 변경했습니다.`);
      setTarget(null);
      setReason("");
    } catch (e) {
      if (!(e instanceof Error && e.message === "취소했습니다.")) {
        setError(signatureError(e, "승인 방식을 변경하지 못했습니다."));
        void loadSignatureMode().then(setSettings).catch(() => {});
      }
    } finally {
      setBusy(false);
    }
  }

  return <>
    <PageTitle>승인 서명 설정</PageTitle>
    <Section className="card stack">
      {settings ? <>
        <p>현재 부장·위원장 승인 방식 <strong>{modes[settings.mode]}</strong></p>
        {settings.restoreHold && <Notice tone="warn" live>자료 복원 검증 중입니다. 운영에서 검증을 마친 뒤 승인 방식을 적용할 수 있습니다.</Notice>}
        {settings.mode === "outage" && <Notice tone="warn">부장·위원장이 서명 없이 승인하고 승인 당시 연락처는 비공개 증빙에 남습니다.</Notice>}
        {settings.mode === "required"
          ? <Button variant="secondary" disabled={settings.restoreHold} onClick={() => { setError(""); setTarget("outage"); }}>장애 승인 허용</Button>
          : <Button variant="primary" disabled={settings.restoreHold} onClick={() => { setError(""); setTarget("required"); }}>서명 필수로 전환</Button>}
      </> : !error && <p role="status">불러오는 중…</p>}
      {error && !target && <Notice tone="error" live>{error}</Notice>}
      {message && <Notice tone="success" live>{message}</Notice>}
    </Section>
    <Sheet open={!!target && !dialog} title={target === "outage" ? "장애 승인 허용" : "서명 필수로 전환"}
      confirmLabel="전환" busy={busy} confirmDisabled={reason.trim().length < 5}
      onConfirm={() => void setMode()} onCancel={() => { setTarget(null); setReason(""); }}>
      <div className="stack">
        <p>변경한 승인 방식과 전환 사유를 관리자와 운영 담당자에게 알립니다.</p>
        <Field label="전환 사유" hint="5자 이상" required>
          <textarea rows={3} value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} disabled={busy} />
        </Field>
        {error && <Notice tone="error" live>{error}</Notice>}
      </div>
    </Sheet>
    {dialog}
  </>;
}

export default function AdminSignatureSettings() {
  return <StaffLayout allow={["admin"]}><main className="page narrow"><SignatureModeSettings /></main></StaffLayout>;
}
