// /claim/new — the claim form (design.md 8.1 작성 화면). Steps: email check → form → review → done.
// 8.1 첫 화면 표시: the email field shows at once; anonymous sign-in + createDraft run in the background (with a
// prepare-request id made once per screen) and only the send-code button waits for them. The codes list loads
// separately and never blocks the email step. The public-device switch is an optional line under the email field
// and never changes the step.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { call, ApiError } from "../../lib/api";
import { createDraftPreparer, ensureAnonymous, newPrepareRequestId, type DraftPreparer, type PrepPhase } from "./lib/anon";
import { loadPublicCodes, type PubCommittee } from "./lib/codes";
import { emptyForm, textOnly, toServerForm, type OwnCheckResult, type UiFile, type UiForm } from "./lib/formModel";
import { clearClaimantInfo, clearFormText, loadClaimantInfo, loadFormText, saveClaimantInfo, saveFormText, wipeAll } from "./lib/local";
import { latestConsentGen } from "./lib/ocrState";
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
  const [prep, setPrep] = useState<PrepPhase>("preparing");
  const [codes, setCodes] = useState<PubCommittee[]>([]);
  const [codesState, setCodesState] = useState<"loading" | "ok" | "error">("loading");
  const requestId = useRef(newPrepareRequestId());
  const preparer = useRef<DraftPreparer | null>(null);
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
  // 6.9.1 기능 표시: createDraft's ocrAvailable (missing = false: the auto-read switch is hidden).
  const [ocrAvailable, setOcrAvailable] = useState(false);
  // 6.9.1 동의 세대 of the draft (a reused draft keeps its gen; the screen still opens off).
  const [ocrConsentGen, setOcrConsentGen] = useState(0);
  const keepGen = (g: number | undefined) => setOcrConsentGen((h) => latestConsentGen(h, g));
  const [ownDup, setOwnDup] = useState<Record<string, OwnCheckResult | null>>({});

  // Anonymous session + draft. The same prepare-request id is reused for every attempt (one draft per screen).
  useEffect(() => {
    const p = createDraftPreparer({
      requestId: requestId.current,
      prepare: async (prepareRequestId) => {
        await ensureAnonymous();
        const d = await call<{ draftId: string; ocrAvailable?: boolean; ocrConsentGen?: number }>("createDraft", { prepareRequestId });
        setOcrAvailable(d.ocrAvailable === true);
        keepGen(d.ocrConsentGen);
        return d.draftId;
      },
      onState: (st) => {
        setPrep(st.phase);
        if (st.draftId) setDraftId(st.draftId);
      },
    });
    preparer.current = p;
    p.start();
    const info = loadClaimantInfo<UiForm["claimant"]>();
    if (info) {
      setRememberInfo(true);
      setForm((f) => ({ ...f, claimant: { ...f.claimant, ...info } }));
    }
    return () => {
      p.dispose();
      preparer.current = null;
    };
  }, []);

  // The codes list is loaded on its own; it is only needed from the classification step.
  function loadCodes() {
    setCodesState("loading");
    loadPublicCodes().then(
      (c) => {
        setCodes(c);
        setCodesState("ok");
      },
      () => setCodesState("error"),
    );
  }
  useEffect(loadCodes, []);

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

  // 이 기기 설정 (optional): switching it never changes the step.
  const deviceSettings = (
    <div className="public-toggle">
      <div className="muted">이 기기 설정 (선택)</div>
      <label className="row">
        <input type="checkbox" checked={publicDevice} onChange={(e) => togglePublic(e.target.checked)} />
        공용 기기에서 작성 중
      </label>
      <div className="muted">켜면 이 기기에 작성 내용을 남기지 않습니다. 켜지 않아도 작성할 수 있습니다.</div>
    </div>
  );

  return (
    <main className="page narrow claimant-page">
      <h1>지출 청구서 작성</h1>
      <KakaoNotice />
      {prep === "staff" && <StaffNotice />}

      {step === "email" && prep !== "staff" && (
        <EmailVerify
          draftId={draftId}
          publicDevice={publicDevice}
          onVerified={onVerified}
          settings={deviceSettings}
          status={<PrepStatus phase={prep} onRetry={() => preparer.current?.start()} />}
        />
      )}
      {draftId && step === "blocked" && <BlockedNotice draftId={draftId} />}
      {notice && step === "form" && <div className="card warn">{notice}</div>}
      {step === "form" && codesState !== "ok" && (
        <div className="card" role="status" aria-live="polite">
          {codesState === "loading" ? (
            "분류 목록을 불러오는 중입니다…"
          ) : (
            <>
              분류 목록을 불러오지 못했습니다.{" "}
              <button className="btn" onClick={loadCodes}>다시 시도</button>
            </>
          )}
        </div>
      )}
      {/* Kept mounted (hidden) on the review step so auto-read and own-claim state survive [고치기]. */}
      {draftId && (step === "form" || step === "review") && (
        <div hidden={step !== "form"}>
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
          ocrAvailable={ocrAvailable}
          ocrConsentGen={ocrConsentGen}
          onOcrConsentGen={keepGen}
          onOwnDupChange={setOwnDup}
        />
        </div>
      )}
      {step === "review" && (
        <ReviewPanel form={form} codes={codes} busy={busy} submitLabel="제출하기" onBack={() => setStep("form")} onSubmit={submit} error={submitError} ownDup={ownDup} />
      )}
      {step !== "email" && step !== "done" && deviceSettings}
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

/** Preparation status (8.1): announced to screen readers; no cause is asserted. */
function PrepStatus({ phase, onRetry }: { phase: PrepPhase; onRetry: () => void }) {
  const text =
    phase === "preparing"
      ? "작성 준비 중입니다…"
      : phase === "slow"
        ? "준비에 시간이 걸리고 있습니다. 잠시만 기다려 주세요."
        : phase === "stalled"
          ? "준비가 아직 끝나지 않았습니다. [다시 시도]를 눌러 주세요."
          : phase === "error"
            ? "준비하지 못했습니다. [다시 시도]를 눌러 주세요. (교회 와이파이에서 여러 명이 동시에 열면 잠깐 막힐 수 있습니다.)"
            : "";
  return (
    <div role="status" aria-live="polite" className="muted">
      {text && <p style={{ margin: 0 }}>{text}</p>}
      {(phase === "stalled" || phase === "error") && (
        <button className="btn" onClick={onRetry}>
          다시 시도
        </button>
      )}
    </div>
  );
}
