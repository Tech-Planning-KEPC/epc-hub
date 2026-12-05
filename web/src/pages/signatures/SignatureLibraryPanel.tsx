import { useEffect, useRef, useState } from "react";
import { ApiError, call } from "../../lib/api";
import { Button, Field, Notice, Section, Sheet } from "../../ui";
import { fmtDate } from "../workflow/format";
import { loadSignatureLibrary, pngDataUrl, signatureError, signatureReason, type SignatureItem, type SignatureLibrary } from "./api";
import { SignatureCanvas } from "./SignatureCanvas";
import { canCropSignature, cropSignaturePhoto, initialSignatureCorners, loadSignaturePhoto, loadSignaturePng, photoBase64, rotatePhoto } from "./photo";
import { CanvasView, PhotoCornerEditor } from "../../components/PhotoCornerEditor";
import type { Quad } from "../claimant/lib/scanGeometry";

type ExtractResult = { status: "pending" | "done" | "failed" | "cancelled"; pngBase64?: string; expiresAt?: number; reason?: string };
const cancelExtraction = (operationId: string) =>
  call("extractMySignature", { mode: "cancel", operationId }).catch(() => undefined);

function formatPhotoError(e: unknown) {
  if (e instanceof Error && e.message === "image_too_large") return "사진이 너무 큽니다. 15 MiB 이하의 사진을 고르거나 다시 찍어 주세요.";
  return "사진을 열 수 없습니다. JPEG·PNG·정적 WebP 한 장을 고르거나 직접 서명해 주세요.";
}

function SignatureEditor({ view, onClose, onSaved, onSaveUncertain, onConsent }: {
  view: SignatureLibrary;
  onClose: () => void;
  onSaved: () => void;
  onSaveUncertain: () => void;
  onConsent: (agreed: boolean) => void;
}) {
  const [mode, setMode] = useState<"direct" | "photo" | "png" | null>(null);
  const [alias, setAlias] = useState("");
  const [png, setPng] = useState<string | null>(null);
  const [photo, setPhoto] = useState<HTMLCanvasElement | null>(null);
  const [directPng, setDirectPng] = useState<File | null>(null);
  const [corners, setCorners] = useState<Quad | null>(null);
  const [cropPreview, setCropPreview] = useState<HTMLCanvasElement | null>(null);
  const [checked, setChecked] = useState(false);
  const [ownPng, setOwnPng] = useState(false);
  const [previewExpiry, setPreviewExpiry] = useState<number | null>(null);
  const [busy, setBusy] = useState<"photo" | "extract" | "save" | null>(null);
  const [error, setError] = useState("");
  const [canCheckOperation, setCanCheckOperation] = useState(false);
  const selectedFile = useRef<HTMLInputElement>(null);
  const op = useRef<string | null>(null);
  const selection = useRef(0);
  const working = useRef<number | null>(null);
  const photoHeading = useRef<HTMLLegendElement>(null);
  const focusNewPhoto = useRef(false);
  useEffect(() => () => {
    selection.current++;
    if (op.current) void cancelExtraction(op.current);
  }, []);
  useEffect(() => {
    if (previewExpiry === null) return;
    const timeout = window.setTimeout(() => {
      setPng(null);
      setError("미리보기가 만료되었습니다. 사진을 다시 확인하고 추출해 주세요.");
    }, Math.max(0, previewExpiry - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [previewExpiry]);

  useEffect(() => {
    if (!photo || mode !== "photo" || !focusNewPhoto.current) return;
    focusNewPhoto.current = false;
    photoHeading.current?.focus();
  }, [photo, mode]);

  useEffect(() => () => {
    if (cropPreview) cropPreview.width = cropPreview.height = 0;
  }, [cropPreview]);

  const cropValid = !!photo && !!corners && canCropSignature(photo, corners);

  function invalidate() {
    const version = ++selection.current;
    working.current = null;
    if (op.current) void cancelExtraction(op.current);
    op.current = null;
    setPng(null);
    setPreviewExpiry(null);
    setCanCheckOperation(false);
    setChecked(false);
    setOwnPng(false);
    setError("");
    setBusy(null);
    return version;
  }

  async function picked(file: File) {
    const version = invalidate();
    setMode("photo");
    setDirectPng((file.type === "image/png" || /\.png$/i.test(file.name)) ? file : null);
    setPhoto(null);
    setCorners(null);
    setCropPreview(null);
    setBusy("photo");
    try {
      const ready = await loadSignaturePhoto(file);
      if (version === selection.current) {
        focusNewPhoto.current = true;
        setCorners(initialSignatureCorners(ready));
        setPhoto(ready);
      }
    } catch (e) {
      if (version === selection.current) setError(formatPhotoError(e));
    } finally {
      if (version === selection.current) setBusy(null);
    }
  }

  async function pickPng(file: File) {
    const version = invalidate();
    setMode("png");
    setPhoto(null);
    setDirectPng(null);
    setCropPreview(null);
    setBusy("photo");
    try {
      const value = await loadSignaturePng(file);
      if (version === selection.current) setPng(value);
    } catch (error) {
      if (version === selection.current) {
        const oversized = error instanceof Error && error.message === "signature_png_size";
        setError(oversized ? "서명 PNG는 1.5 MiB 이하, 긴 변 1,600px 이하여야 합니다."
          : "서명 PNG를 열 수 없습니다. 서명만 잘라 저장한 정적 PNG를 다시 선택해 주세요.");
      }
    } finally {
      if (version === selection.current) setBusy(null);
    }
  }

  function toggleCropPreview() {
    if (busy || !photo || !corners || !cropValid) return;
    if (cropPreview) {
      setCropPreview(null);
      return;
    }
    try {
      setCropPreview(cropSignaturePhoto(photo, corners));
      setError("");
    } catch {
      setError("자른 영역을 미리 볼 수 없습니다. 모서리를 다시 맞춰 주세요.");
    }
  }

  async function showResult(result: ExtractResult, operationId: string, version: number) {
    for (let i = 0; result.status === "pending" && i < 12; i++) {
      await new Promise((resolve) => window.setTimeout(resolve, 1200));
      if (version !== selection.current) return;
      result = await call<ExtractResult>("extractMySignature", { mode: "status", operationId });
    }
    if (version !== selection.current) return;
    if (result.status === "done" && result.pngBase64) {
      setPng(result.pngBase64);
      setPreviewExpiry(result.expiresAt ?? Date.now() + 15 * 60_000);
    } else if (result.status === "pending") {
      setCanCheckOperation(true);
      setError("아직 서명을 추출하고 있습니다. 같은 작업의 결과를 다시 확인할 수 있습니다.");
    } else {
      setPng(null);
      setError(signatureReason(result.reason, "서명을 추출하지 못했습니다. 사진을 다시 자르거나 직접 서명해 주세요."));
    }
  }

  async function extract(resume: boolean) {
    if (working.current !== null || !cropPreview || !checked || !view.ai.enabled) return;
    const version = selection.current;
    working.current = version;
    setBusy("extract");
    setError("");
    setPng(null);
    setPreviewExpiry(null);
    setCanCheckOperation(false);
    try {
      if (resume && op.current) {
        const operationId = op.current;
        await showResult(await call<ExtractResult>("extractMySignature", { mode: "status", operationId }), operationId, version);
        return;
      }
      if (op.current) await cancelExtraction(op.current);
      const base64 = await photoBase64(cropPreview);
      if (version !== selection.current) return;
      if (!view.ai.agreed) {
        await call("setMySignatureConsent", { noticeVersion: view.ai.noticeVersion, agreed: true });
        if (version !== selection.current) return;
        onConsent(true);
      }
      const operationId = crypto.randomUUID();
      op.current = operationId;
      const result = await call<ExtractResult>("extractMySignature", { mode: "start", operationId, photoBase64: base64 });
      await showResult(result, operationId, version);
    } catch (e) {
      if (version === selection.current) {
        setCanCheckOperation(!!op.current);
        setError(signatureError(e, "결과를 확인하지 못했습니다. 같은 작업의 결과를 확인하거나 직접 서명할 수 있습니다."));
      }
    } finally {
      if (working.current === version) working.current = null;
      if (version === selection.current) setBusy(null);
    }
  }

  async function save() {
    if (working.current !== null || !png || (mode === "png" && !ownPng) || (mode === "photo" && (!cropPreview || !op.current || (previewExpiry !== null && previewExpiry <= Date.now())))) return;
    const version = selection.current;
    working.current = version;
    setError("");
    setBusy("save");
    try {
      await call("saveMySignature", { alias: alias.trim() || undefined, ...(mode === "photo" ? { operationId: op.current } : { pngBase64: png }) });
      if (version !== selection.current) return;
      op.current = null;
      onSaved();
    } catch (e) {
      if (version !== selection.current) return;
      if (!(e instanceof ApiError) || ["functions/unavailable", "functions/deadline-exceeded", "functions/internal", "functions/unknown"].includes(e.code)) {
        if (mode === "photo") op.current = null;
        onSaveUncertain();
      } else {
        setError(signatureError(e, "서명을 저장하지 못했습니다. 다시 시도해 주세요."));
      }
    } finally {
      if (working.current === version) working.current = null;
      setBusy(null);
    }
  }

  return <div className="signature-library-item stack">
    <h3>서명 추가</h3>
    <div className="signature-actions">
      <Button variant="secondary" disabled={busy === "save"} onClick={() => {
        invalidate();
        setPhoto(null);
        setDirectPng(null);
        setCropPreview(null);
        setMode("direct");
      }}>화면에 서명</Button>
      <Button variant="secondary" disabled={busy === "save"} onClick={() => selectedFile.current?.click()}>
        <span className="only-phone">휴대폰에서 가져오기</span>
        <span className="hide-phone">사진 가져오기</span>
      </Button>
      <input ref={selectedFile} type="file" accept={view.ai.enabled ? "image/*,.heic,.heif" : "image/png,.png"}
        hidden aria-label="서명 파일" onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void (view.ai.enabled ? picked(file) : pickPng(file));
        }} />
    </div>
    {view.ai.enabled ? <p className="muted">흰 종이에 검은색이나 진한 색 펜으로 본인 서명 하나만 쓰고, 다른 글자나 표시 없이 밝은 곳에서 찍어 주세요. 사진 선택 화면에서 촬영하거나 보관된 사진을 골라 주세요.</p>
      : <p className="muted">화면에서 직접 서명하거나 잘라낸 PNG를 불러올 수 있습니다.</p>}
    {mode === "direct" && <SignatureCanvas disabled={busy === "save"} onChange={setPng} />}
    {busy === "photo" && <p role="status">사진을 불러오는 중…</p>}
    {mode === "photo" && photo && corners && <>
      <fieldset className="signature-selection" disabled={busy === "save"}>
        <legend ref={photoHeading} tabIndex={-1}>서명 영역 선택</legend>
        {cropPreview ? (
          <div className="signature-corner-area">
            <CanvasView canvas={cropPreview} label="자른 서명 사진 미리보기" fill />
          </div>
        ) : (
          <>
            <p className="muted">흑백 사진에서 직사각형의 크기를 조절해 서명 전체와 약간의 여백을 골라 주세요.</p>
            <PhotoCornerEditor className="signature-corner-area" canvas={photo} quad={corners}
              label="흑백 서명 사진" outlineOnly disabled={busy === "save"}
              onChange={(next) => { invalidate(); setCorners(next); }} />
          </>
        )}
        <div className="signature-actions">
          {!cropPreview && <>
            <Button variant="text" onClick={() => {
              invalidate();
              const rotated = rotatePhoto(photo);
              setPhoto(rotated);
              setCorners(initialSignatureCorners(rotated));
            }}>오른쪽으로 90° 회전</Button>
            <Button variant="text" onClick={() => { invalidate(); setCorners(initialSignatureCorners(photo)); }}>모서리 초기화</Button>
            {directPng && <Button variant="text" onClick={() => void pickPng(directPng)}>이 PNG를 그대로 등록</Button>}
          </>}
          <Button variant={cropPreview ? "secondary" : "primary"} block={false}
            onClick={toggleCropPreview} disabled={!cropValid || busy !== null}>
            {cropPreview ? "원본으로 돌아가기" : "자른 영역 보기"}
          </Button>
        </div>
        {!cropValid && <p className="error" role="status">모서리가 겹치지 않도록 충분히 넓게 골라 주세요.</p>}
      </fieldset>
      {cropPreview && <>
        <Notice tone="info">
          서명 영역을 찾기 위해 선택한 흑백 사진만 Google Cloud의 미국 엔드포인트로 전송합니다. 업체 약관에 따라 사전 허락이나 지시 없이 학습에 쓰지 않으며, 남용 감지 목적으로 요청이 일정 기간 기록될 수 있습니다. 직접 서명하는 방법도 있습니다.
          {" "}<a href="https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/zero-data-retention" target="_blank" rel="noreferrer">데이터 보관 안내</a>
          {" · "}<a href="https://docs.cloud.google.com/vertex-ai/generative-ai/docs/learn/locations" target="_blank" rel="noreferrer">처리 위치 안내</a>
        </Notice>
        <label className="row"><input type="checkbox" checked={checked} disabled={busy !== null} onChange={(e) => setChecked(e.target.checked)} />
          안내를 확인했으며 자른 사진을 AI로 보내는 데 동의합니다.
        </label>
        <div className="signature-actions">
          <Button variant="secondary" onClick={() => void extract(false)} disabled={!checked || busy !== null}>AI로 서명 추출</Button>
          {canCheckOperation && <Button variant="secondary" onClick={() => void extract(true)} disabled={busy !== null}>같은 작업 결과 확인</Button>}
        </div>
        {busy === "extract" && <p role="status">서명을 추출하는 중…</p>}
      </>}
    </>}
    {mode === "photo" && cropPreview && png && <>
      <img className="signature-preview" src={pngDataUrl(png)} alt="저장할 서명 미리보기" />
      <p>획이 잘리거나 다른 표시가 섞였으면 다시 자르거나 촬영해 주세요.</p>
    </>}
    {mode === "png" && png && <>
      <img className="signature-preview" src={pngDataUrl(png)} alt="불러온 서명 PNG 미리보기" />
      <label className="row">
        <input type="checkbox" checked={ownPng} disabled={busy === "save"} onChange={(event) => setOwnPng(event.target.checked)} />
        선택한 이미지는 본인 서명입니다.
      </label>
    </>}
    <Field label="별칭 (선택)"><input value={alias} maxLength={30} onChange={(e) => setAlias(e.target.value)} disabled={busy === "save"} /></Field>
    {error && <Notice tone="error" live>{error}</Notice>}
    <div className="signature-actions">
      <Button variant="primary" onClick={() => void save()} busy={busy === "save"} disabled={!png || busy !== null || (mode === "png" && !ownPng) || (mode === "photo" && !cropPreview)}>저장</Button>
      <Button variant="secondary" onClick={onClose} disabled={busy === "save"}>취소</Button>
    </div>
  </div>;
}

export function SignatureLibraryPanel({ registerForApproval = false, onReturnToApproval }: {
  registerForApproval?: boolean;
  onReturnToApproval?: () => void;
} = {}) {
  const [view, setView] = useState<SignatureLibrary | null>(null);
  const [reload, setReload] = useState(0);
  const [editor, setEditor] = useState(registerForApproval);
  const [checkingSave, setCheckingSave] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [deleting, setDeleting] = useState<SignatureItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  useEffect(() => {
    let active = true;
    loadSignatureLibrary().then((result) => {
      if (active) {
        setView(result);
        setCheckingSave(false);
      }
    }).catch((e) => {
      if (active) {
        setView(null);
        setCheckingSave(false);
        setError(signatureError(e, "내 서명을 불러오지 못했습니다."));
      }
    });
    return () => { active = false; };
  }, [reload]);
  async function remove() {
    if (!deleting || busy) return;
    setBusy(true);
    setError("");
    try {
      await call("deleteMySignature", { signatureId: deleting.signatureId });
      setView((before) => before && { ...before, items: before.items.filter((item) => item.signatureId !== deleting.signatureId), canAdd: true });
      setReload((n) => n + 1);
      setDeleting(null);
      setMessage("서명을 삭제했습니다.");
    } catch (e) {
      setError(signatureError(e, "서명을 삭제하지 못했습니다. 같은 서명의 삭제를 다시 시도할 수 있습니다."));
    } finally {
      setBusy(false);
    }
  }
  function updateConsent(agreed: boolean) {
    setView((before) => before && { ...before, ai: { ...before.ai, agreed } });
  }
  async function withdraw() {
    if (!view || busy) return;
    setBusy(true);
    setEditor(false);
    setError("");
    try {
      await call("setMySignatureConsent", { noticeVersion: view.ai.noticeVersion, agreed: false });
      updateConsent(false);
      setMessage("AI 서명 추출 동의를 철회했습니다.");
    } catch (e) {
      setError(signatureError(e, "동의를 철회하지 못했습니다. 다시 시도해 주세요."));
    } finally {
      setBusy(false);
    }
  }
  const canAdd = !!view && (view.canAdd ?? view.items.length < 5);
  return <Section title="내 서명" className="stack">
    {error && !deleting && <Notice tone="error" live>{error}</Notice>}
    {message && <Notice tone="success" live>{message}</Notice>}
    {uncertain && <Notice tone="warn" live>저장 응답을 받지 못했습니다. 목록에서 저장 여부를 확인해 주세요.</Notice>}
    {checkingSave && <p role="status">저장된 서명을 다시 확인하는 중…</p>}
    {!view && !error && <p role="status">내 서명을 불러오는 중…</p>}
    {!view && error && <Button variant="secondary" onClick={() => { setError(""); setReload((n) => n + 1); }}>다시 시도</Button>}
    {view && <>
      {view.items.length === 0 && <p className="muted">저장된 서명이 없습니다.</p>}
      {view.items.map((item, index) => <div className="signature-library-item stack" key={item.signatureId}>
        <strong>{item.alias ?? `서명 ${index + 1}`}</strong>
        <img className="signature-preview" src={pngDataUrl(item.pngBase64)} alt="저장한 서명" />
        <p className="muted">추가일 {fmtDate(item.createdAt)}</p>
        <Button variant="danger" disabled={busy || editor} onClick={() => { setError(""); setDeleting(item); }}>삭제</Button>
      </div>)}
      {editor && canAdd && <SignatureEditor view={view} onClose={() => setEditor(false)} onConsent={updateConsent}
        onSaved={() => {
          setEditor(false); setUncertain(false); setCheckingSave(true);
          setMessage("서명을 저장했습니다."); setReload((n) => n + 1);
        }}
        onSaveUncertain={() => {
          setEditor(false); setUncertain(true); setCheckingSave(true); setReload((n) => n + 1);
        }} />}
      <div className="signature-actions">
        {onReturnToApproval && (!editor || !canAdd) && !checkingSave && view.items.length > 0 &&
          <Button variant="primary" onClick={onReturnToApproval}>청구서로 돌아가 승인 계속</Button>}
        {!editor && <Button variant="secondary" disabled={busy || checkingSave || !canAdd} onClick={() => {
          setMessage(""); setUncertain(false); setEditor(true);
        }}>서명 추가</Button>}
        {view.ai.agreed && <Button variant="text" busy={busy && !deleting} onClick={() => void withdraw()}>AI 처리 동의 철회</Button>}
      </div>
      {!canAdd && (view.items.length < 5
        ? <Notice tone="warn">사용할 수 없는 서명이 저장 한도를 차지하고 있습니다. 관리자에게 확인을 요청해 주세요.</Notice>
        : <p className="muted">서명은 최대 5개 저장할 수 있습니다. 새 서명을 추가하려면 먼저 기존 서명을 삭제해 주세요.</p>)}
    </>}
    <Sheet open={!!deleting} title="저장한 서명을 삭제할까요?" confirmLabel="삭제" destructive busy={busy}
      onCancel={() => setDeleting(null)} onConfirm={() => void remove()}>
      {deleting && <>
        {deleting.alias && <p>{deleting.alias}</p>}
        <img className="signature-preview" src={pngDataUrl(deleting.pngBase64)} alt="삭제할 서명 미리보기" />
        <p>새 승인에는 이 서명을 사용할 수 없습니다. 이전 승인에 사용된 사본은 해당 청구서에 남습니다. 이미 내려받은 사본은 이 화면에서 삭제할 수 없습니다.</p>
      </>}
      {error && <Notice tone="error" live>{error}</Notice>}
    </Sheet>
  </Section>;
}
