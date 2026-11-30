// /claim/new — the claim form (design.md 8.1 작성 화면). Steps: email check → form → review → done.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { call, ApiError } from "../../lib/api";
import { ensureAnonymous, StaffSessionError } from "./lib/anon";
import { loadPublicCodes, type PubCommittee } from "./lib/codes";
import { emptyForm, textOnly, toServerForm, type UiFile, type UiForm } from "./lib/formModel";
import { clearClaimantInfo, clearFormText, loadClaimantInfo, loadFormText, saveClaimantInfo, saveFormText, wipeAll } from "./lib/local";
import { EmailVerify } from "./components/EmailVerify";
import { ClaimForm } from "./components/ClaimForm";
import { ReviewPanel } from "./components/ReviewPanel";
import { BlockedNotice } from "./components/BlockedNotice";
import { KakaoNotice } from "./components/KakaoNotice";
import { StaffNotice } from "./components/StaffNotice";
import type { ConflictKind } from "./components/ReceiptCard";
import { submitErrorText, type SubmitResult } from "./lib/submitResult";

type Step = "email" | "blocked" | "form" | "review" | "done";

export default function ClaimNewPage() {
  const [draftId, setDraftId] = useState<string | null>(null);
  const [codes, setCodes] = useState<PubCommittee[]>([]);
  const [initError, setInitError] = useState<"staff" | "other" | null>(null);
  const [publicDevice, setPublicDevice] = useState(false);
  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [form, setForm] = useState<UiForm>(() => loadFormText<UiForm>() ?? emptyForm());
  const [rememberInfo, setRememberInfo] = useState(false);
  const [conflicts, setConflicts] = useState<Record<string, ConflictKind[]>>({});
  const [badItems, setBadItems] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [done, setDone] = useState<{ claimNo: string } | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        await ensureAnonymous();
        const [d, c] = await Promise.all([call<{ draftId: string }>("createDraft", {}), loadPublicCodes()]);
        if (!alive) return;
        setDraftId(d.draftId);
        setCodes(c);
      } catch (e) {
        if (alive) setInitError(e instanceof StaffSessionError ? "staff" : "other");
      }
    })();
    const info = loadClaimantInfo<UiForm["claimant"]>();
    if (info) {
      setRememberInfo(true);
      setForm((f) => ({ ...f, claimant: { ...f.claimant, ...info } }));
    }
    return () => {
      alive = false;
    };
  }, []);

  // 작성 중인 글 내용만 기기에 임시 저장 (7일). 공용 기기 모드에서는 아무것도 저장하지 않는다.
  useEffect(() => {
    if (!publicDevice && step !== "done") saveFormText(textOnly(form));
  }, [form, publicDevice, step]);

  function togglePublic(on: boolean) {
    setPublicDevice(on);
    if (on) {
      wipeAll();
      setRememberInfo(false);
    }
  }

  async function onVerified(verifiedEmail: string) {
    setEmail(verifiedEmail);
    try {
      const r = await call<{ blocked: boolean }>("checkClaimantEligibility", { draftId });
      setStep(r.blocked ? "blocked" : "form");
    } catch {
      setStep("form"); // the server checks again at submit
    }
  }

  async function submit() {
    if (!draftId) return;
    setBusy(true);
    setSubmitError(null);
    try {
      const r = await call<SubmitResult>("submitClaim", { draftId, form: toServerForm(form) });
      if (r.ok) {
        clearFormText();
        if (rememberInfo && !publicDevice) saveClaimantInfo(form.claimant);
        else clearClaimantInfo();
        setDone({ claimNo: r.claimNo });
        setStep("done");
        return;
      }
      if (r.reason === "duplicate") {
        const m: Record<string, ConflictKind[]> = {};
        r.conflicts.forEach((c) => (m[c.receiptId] = [...(m[c.receiptId] ?? []), c.kind as ConflictKind]));
        setConflicts(m);
        setNotice("이미 청구된 영수증과 겹치는 카드가 있습니다. 표시된 카드를 확인하고 다시 제출해 주세요. 작성한 내용은 그대로 있습니다.");
        setStep("form");
      } else {
        setSubmitError("제출이 여러 번 거부되어 더 진행할 수 없습니다. 재정부에 문의해 주세요.");
      }
    } catch (e) {
      if (e instanceof ApiError && e.reason === "claimant_blocked") return setStep("blocked");
      if (e instanceof ApiError && e.reason === "item_unavailable") {
        setBadItems(new Set((e.details?.items ?? []).map((x: { itemCode: string }) => x.itemCode)));
        setNotice("사용이 중지된 항목이 있습니다. 표시된 영수증의 항목을 다시 골라 주세요.");
        return setStep("form");
      }
      setSubmitError(submitErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  const openFile = (f: UiFile) => f.previewUrl && window.open(f.previewUrl, "_blank", "noopener");

  return (
    <main className="page narrow claimant-page">
      <h1>지출 청구서 작성</h1>
      <KakaoNotice />
      {initError === "staff" && <StaffNotice />}
      {initError === "other" && (
        <div className="card error">
          지금은 시작할 수 없습니다. 잠시 뒤 다시 시도해 주세요. (교회 와이파이에서 여러 명이 동시에 열면 잠깐 막힐 수 있습니다.)
          <div><button className="btn" onClick={() => window.location.reload()}>다시 시도</button></div>
        </div>
      )}
      {step !== "done" && (
        <label className="row public-toggle">
          <input type="checkbox" checked={publicDevice} onChange={(e) => togglePublic(e.target.checked)} />
          공용 기기에서 작성 중 (이 기기에 아무것도 저장하지 않음)
        </label>
      )}

      {draftId && step === "email" && <EmailVerify draftId={draftId} publicDevice={publicDevice} onVerified={onVerified} />}
      {draftId && step === "blocked" && <BlockedNotice draftId={draftId} />}
      {notice && step === "form" && <div className="card warn">{notice}</div>}
      {draftId && step === "form" && (
        <ClaimForm
          draftId={draftId}
          codes={codes}
          form={form}
          setForm={setForm}
          serverConflicts={conflicts}
          serverUnavailableItems={badItems}
          email={email}
          publicDevice={publicDevice}
          rememberInfo={rememberInfo}
          onRememberInfo={setRememberInfo}
          onOpenFile={openFile}
          onNext={() => {
            setStep("review");
            window.scrollTo({ top: 0 });
          }}
          nextLabel="확인 화면으로"
        />
      )}
      {step === "review" && (
        <ReviewPanel form={form} codes={codes} busy={busy} submitLabel="제출하기" onBack={() => setStep("form")} onSubmit={submit} error={submitError} />
      )}
      {step === "done" && done && (
        <div className="card stack done-card">
          <h2 style={{ margin: 0 }}>제출했습니다</h2>
          <p style={{ margin: 0 }}>
            청구 번호 <strong className="total-big">{done.claimNo}</strong>
          </p>
          <p style={{ margin: 0 }}>확인된 이메일로 조회 링크 발송을 요청했습니다. 몇 분 안에 도착합니다.</p>
          <p className="muted" style={{ margin: 0 }}>진행 상황은 이메일의 링크에서 볼 수 있습니다.</p>
          <Link className="btn" to="/">처음으로</Link>
        </div>
      )}
    </main>
  );
}
