// /claim/new — the claim form (design.md 8.1 작성 화면, 8.3.4 ②③④⑤). Steps: email check → form → review → done.
// 8.1 첫 화면 표시: the email field shows at once; anonymous sign-in + createDraft run in the background (with a
// prepare-request id made once per screen) and only the send-code button waits for them. The codes list loads
// separately and never blocks the email step. The 공용 기기 box sits in the "이 기기 설정" line under the email field
// and never changes the step by itself.
// After the email is verified (code, or this browser's remembered device, 10.3 Q53):
//   - the text saved on this device for that same email (7 days) is restored; then the last claim's values fill whatever is still empty
//     filled into the empty fields (getClaimantPrefill, 8.1 Q52) with "지난 청구 정보로 채웠어요 [지우기]".
//   - prefilled personal fields are never saved on the device; late prefill answers are dropped after an email
//     change, [지우기], a 공용 기기 change or leaving the screen.
//   - device_verification_lost (remembered device forgotten/expired) or a public-device switch that cleared a device
//     verification → back to the code; non-personal content stays, prefilled personal fields are cleared.
import { useEffect, useRef, useState } from "react";
import { PATHS } from "@shared/urls";
import { call, ApiError } from "../../lib/api";
import { AppHeader, Button, Icon, LinkButton, Notice, PageTitle } from "../../ui";
import { warmOcr } from "./lib/ocrWarm";
import { createDraftPreparer, ensureAnonymous, newPrepareRequestId, type DraftPreparer, type PrepPhase } from "./lib/anon";
import { loadPublicCodes, type PubCommittee } from "./lib/codes";
import { emptyForm, newReceipt, textOnly, toServerForm, type OwnCheckResult, type UiFile, type UiForm } from "./lib/formModel";
import { clearFormText, emailKey, loadFormText, migrateLegacy, saveFormText, wipeAll } from "./lib/local";
import {
  applyPrefill,
  clearPrefill,
  forStorage,
  hasSnapshot,
  mergeSnapshots,
  needsPayeeConfirm,
  payeeConfirmKey,
  withoutContacts,
  type ClaimantPrefill,
  type PrefillSnapshot,
} from "./lib/prefill";
import { DeviceSettings, EmailVerify, type EmailVerifiedResult } from "./components/EmailVerify";
import { ClaimForm } from "./components/ClaimForm";
import { ReviewPanel } from "./components/ReviewPanel";
import { BlockedNotice } from "./components/BlockedNotice";
import { KakaoNotice } from "./components/KakaoNotice";
import { StaffNotice } from "./components/StaffNotice";
import type { ConflictKind } from "./components/ReceiptCard";
import { submitErrorText, type SubmitResult } from "./lib/submitResult";

type Step = "email" | "blocked" | "form" | "review" | "done";

/** The remembered-device verification of this draft no longer holds (10.3 28차 F2): verify by code again. */
const isLost = (e: unknown) => e instanceof ApiError && (e.reason === "device_verification_lost" || e.reason === "email_not_verified");

/** A saved form from the device, completed to the current shape. */
function fromSaved(saved: Partial<UiForm>): UiForm {
  const base = emptyForm();
  return {
    ...base,
    ...saved,
    claimant: { ...base.claimant, ...(saved.claimant ?? {}) },
    payee: { ...base.payee, ...(saved.payee ?? {}) },
    receipts: saved.receipts?.length ? saved.receipts : [newReceipt()],
  };
}

export default function ClaimNewPage() {
  const [draftId, setDraftId] = useState<string | null>(null);
  const [prep, setPrep] = useState<PrepPhase>("preparing");
  const [codes, setCodes] = useState<PubCommittee[]>([]);
  const [codesState, setCodesState] = useState<"loading" | "ok" | "error">("loading");
  const requestId = useRef(newPrepareRequestId());
  const preparer = useRef<DraftPreparer | null>(null);
  const [publicDevice, setPublicDevice] = useState(false);
  const [step, setStep] = useState<Step>("email");
  /** The verified email ("" before the first verification). */
  const [email, setEmail] = useState("");
  /** Why the code step is shown again (null: first verification). */
  const [reverify, setReverify] = useState<null | "lost" | "public">(null);
  /** Bumped every time the code step is shown again (resets EmailVerify; stale answers check it). */
  const [verifyRound, setVerifyRound] = useState(0);
  const roundRef = useRef(0);
  const [form, setForm] = useState<UiForm>(emptyForm);
  const formRef = useRef(form);
  formRef.current = form;
  const [prefilled, setPrefilled] = useState<PrefillSnapshot | null>(null);
  const prefilledRef = useRef(prefilled);
  prefilledRef.current = prefilled;
  /** Prefill answers are applied only when this is unchanged since the request (8.1 언제 채우나). */
  const prefillGen = useRef(0);
  const everVerified = useRef(false);
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<Record<string, ConflictKind[]>>({});
  const [badItems, setBadItems] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [done, setDone] = useState<{ claimNo: string } | null>(null);
  // 6.9.1 기능 표시: createDraft's ocrAvailable (missing = false: photos are not read).
  const [ocrAvailable, setOcrAvailable] = useState(false);
  const [ownDup, setOwnDup] = useState<Record<string, OwnCheckResult | null>>({});

  // Anonymous session + draft. The same prepare-request id is reused for every attempt (one draft per screen).
  useEffect(() => {
    // 8.1 기기 저장: the old "다음에도 이 정보 채우기" value goes; an old email-less save loses its contacts.
    migrateLegacy((f) => withoutContacts(f as UiForm));
    const p = createDraftPreparer({
      requestId: requestId.current,
      prepare: async (prepareRequestId) => {
        await ensureAnonymous();
        const d = await call<{ draftId: string; ocrAvailable?: boolean }>("createDraft", { prepareRequestId });
        setOcrAvailable(d.ocrAvailable === true);
        // Wake the auto-read functions while the user types the email (cold start ~5 s, 6.9.3 깨우기).
        warmOcr(d.draftId, d.ocrAvailable === true);
        return d.draftId;
      },
      onState: (st) => {
        setPrep(st.phase);
        if (st.draftId) setDraftId(st.draftId);
      },
    });
    preparer.current = p;
    p.start();
    const gen = prefillGen;
    return () => {
      gen.current++; // late prefill answers after leaving the screen are dropped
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

  // 작성 중인 글 내용만 기기에 임시 저장 (7일, 확인된 이메일 기준). 지난 청구에서 채운 개인 정보는 넣지 않는다.
  // 공용 기기 모드에서는 아무것도 저장하지 않는다.
  useEffect(() => {
    if (!email || publicDevice || step === "done") return;
    saveFormText(email, textOnly(forStorage(form, prefilled)));
  }, [form, prefilled, publicDevice, step, email]);

  /** Show the code step again; personal fields filled from the last claim are cleared, the rest stays. */
  function backToCode(reason: "lost" | "public") {
    prefillGen.current++;
    roundRef.current++;
    const c = clearPrefill(formRef.current, prefilledRef.current, { personalOnly: true });
    setForm(c.form);
    setPrefilled(c.rest);
    setConfirmedKey(null);
    setReverify(reason);
    setVerifyRound(roundRef.current);
    setStep("email");
    window.scrollTo({ top: 0 });
  }

  function togglePublic(on: boolean) {
    setPublicDevice(on);
    prefillGen.current++;
    if (on) wipeAll();
    if (!draftId) return; // the verification call carries the mode itself
    const round = roundRef.current;
    call<{ publicDevice: boolean; verificationCleared: boolean }>("setDraftPublicDevice", { draftId, publicDevice: on })
      .then((r) => {
        if (r.verificationCleared && round === roundRef.current && everVerified.current) backToCode("public");
      })
      .catch(() => undefined);
  }

  function loadPrefill(gen: number) {
    if (!draftId) return;
    call<{ prefill: ClaimantPrefill | null }>("getClaimantPrefill", { draftId })
      .then((r) => {
        if (gen !== prefillGen.current || !r.prefill) return;
        const { form: next, filled } = applyPrefill(formRef.current, r.prefill);
        if (!hasSnapshot(filled)) return;
        setForm(next);
        setPrefilled((prev) => mergeSnapshots(prev, filled));
      })
      .catch((e) => {
        // Errors are silent (nothing is filled), except a lost device verification: back to the code.
        if (gen === prefillGen.current && isLost(e)) backToCode("lost");
      });
  }

  async function onVerified(res: EmailVerifiedResult) {
    const round = roundRef.current;
    prefillGen.current++;
    const gen = prefillGen.current;
    let base = formRef.current;
    let snap = prefilledRef.current;
    // A different email: what was filled for the previous one goes; the new one is filled afresh.
    if (everVerified.current && emailKey(res.email) !== emailKey(email)) {
      base = clearPrefill(base, snap).form;
      snap = null;
    }
    if (!everVerified.current && !publicDevice) {
      const saved = loadFormText<Partial<UiForm>>(res.email);
      if (saved) {
        base = fromSaved(saved);
      }
    }
    everVerified.current = true;
    setForm(base);
    setPrefilled(snap);
    setEmail(res.email);
    setReverify(null);
    let blocked = false;
    try {
      blocked = (await call<{ blocked: boolean }>("checkClaimantEligibility", { draftId })).blocked;
    } catch (e) {
      if (isLost(e) && round === roundRef.current) return backToCode("lost");
      // otherwise the server checks again at submit
    }
    if (round !== roundRef.current) return;
    setStep(blocked ? "blocked" : "form");
    // Prefill fills only empty fields, so it also completes a restored text-only save (personal fields are never saved).
    if (!blocked) loadPrefill(gen);
  }

  function clearPrefilled() {
    prefillGen.current++;
    setForm(clearPrefill(formRef.current, prefilledRef.current).form);
    setPrefilled(null);
    setConfirmedKey(null);
  }

  const confirmNeeded = needsPayeeConfirm(form, prefilled);
  const confirmKey = payeeConfirmKey(form);
  const confirmed = confirmedKey === confirmKey;

  async function submit() {
    if (!draftId || (confirmNeeded && !confirmed)) return;
    setBusy(true);
    setSubmitError(null);
    try {
      const r = await call<SubmitResult>("submitClaim", { draftId, form: toServerForm(form) });
      if (r.ok) {
        prefillGen.current++;
        clearFormText();
        setDone({ claimNo: r.claimNo });
        setStep("done");
        window.scrollTo({ top: 0 });
        return;
      }
      if (r.reason === "duplicate") {
        const m: Record<string, ConflictKind[]> = {};
        r.conflicts.forEach((c) => (m[c.receiptId] = [...(m[c.receiptId] ?? []), c.kind as ConflictKind]));
        setConflicts(m);
        setNotice("이미 청구된 영수증과 겹치는 카드가 있습니다. 표시된 카드를 확인해 주세요.");
        setStep("form");
      } else {
        setSubmitError("제출이 여러 번 거부되어 더 진행할 수 없습니다. 재정부에 문의해 주세요.");
      }
    } catch (e) {
      if (isLost(e)) return backToCode("lost");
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

  const prefillNotice = hasSnapshot(prefilled) ? (
    <Notice
      tone="info"
      className="prefill-notice"
      action={
        <Button variant="text" className="small-text" onClick={clearPrefilled}>
          지우기
        </Button>
      }
    >
      지난 청구 정보로 채웠어요
    </Notice>
  ) : null;

  return (
    <>
      {/* 작성 중에는 로고를 링크로 만들지 않는다 (8.0). */}
      <AppHeader linkTo={step === "done" ? PATHS.home : undefined} />
      <main className="page narrow claimant-page">
        {step !== "done" && (
          <PageTitle sub={step === "form" ? "(선택)이 없는 칸은 꼭 채워 주세요" : undefined}>
            {step === "review" ? "제출 전 확인" : "지출 청구서 작성"}
          </PageTitle>
        )}
        <KakaoNotice />
        {prep === "staff" && <StaffNotice />}

        {step === "email" && prep !== "staff" && (
          <>
            {reverify && (
              <Notice tone="warn" live>
                {reverify === "lost"
                  ? "이 기기의 이메일 기억이 끝났어요. 확인 코드로 다시 확인해 주세요."
                  : "공용 기기로 바꿔서 확인 코드로 다시 확인합니다."}
              </Notice>
            )}
            <EmailVerify
              key={verifyRound}
              mode="new"
              draftId={draftId}
              initialEmail={email}
              publicDevice={publicDevice}
              onPublicDeviceChange={togglePublic}
              onVerified={(r) => void onVerified(r)}
              status={<PrepStatus phase={prep} onRetry={() => preparer.current?.start()} />}
            />
          </>
        )}
        {draftId && step === "blocked" && <BlockedNotice draftId={draftId} />}
        {notice && step === "form" && <Notice tone="warn">{notice}</Notice>}
        {step === "form" && codesState !== "ok" && (
          <Notice tone={codesState === "error" ? "error" : "info"} live>
            {codesState === "loading" ? (
              "분류 목록을 불러오는 중입니다…"
            ) : (
              <>
                분류 목록을 불러오지 못했습니다.{" "}
                <Button variant="text" className="small-text inline" onClick={loadCodes}>다시 시도</Button>
              </>
            )}
          </Notice>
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
              onOpenFile={openFile}
              onNext={() => {
                setStep("review");
                window.scrollTo({ top: 0 });
              }}
              nextLabel="확인 화면으로"
              ocrAvailable={ocrAvailable}
              onOwnDupChange={setOwnDup}
              top={prefillNotice}
              beforeBar={<DeviceSettings publicDevice={publicDevice} onPublicDeviceChange={togglePublic} />}
            />
          </div>
        )}
        {step === "review" && (
          <ReviewPanel
            form={form}
            codes={codes}
            busy={busy}
            submitLabel="제출하기"
            onBack={() => setStep("form")}
            onSubmit={() => void submit()}
            error={submitError}
            ownDup={ownDup}
            payeeConfirm={confirmNeeded ? { checked: confirmed, onChange: (c) => setConfirmedKey(c ? confirmKey : null) } : null}
          />
        )}
        {step === "done" && done && (
          <section className="done-card" aria-labelledby="done-title">
            <span className="done-icon" aria-hidden="true">
              <Icon name="check" />
            </span>
            <h1 id="done-title">제출했습니다</h1>
            <p className="done-label">청구 번호</p>
            <p className="total-big">{done.claimNo}</p>
            <p className="done-sub">진행 상황을 이메일로 알려 드려요</p>
            <div className="done-actions">
              <LinkButton to={PATHS.claimView}>내 청구 확인하기</LinkButton>
              <LinkButton variant="text" to={PATHS.home}>처음으로</LinkButton>
            </div>
          </section>
        )}
      </main>
    </>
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
            ? "준비하지 못했습니다. [다시 시도]를 눌러 주세요."
            : "";
  return (
    <div role="status" aria-live="polite" className="prep-status">
      {text && <p>{text}</p>}
      {(phase === "stalled" || phase === "error") && <Button onClick={onRetry}>다시 시도</Button>}
    </div>
  );
}
