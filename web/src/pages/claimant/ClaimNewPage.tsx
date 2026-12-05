// /claim/new — the claim form (design.md 8.1 작성 화면, 8.3.4 ②③④⑤). Steps: email check → form → review → done.
// 8.1 첫 화면 표시: the email field shows at once; anonymous sign-in + createDraft run in the background (with a
// prepare-request id made once per screen) and only the send-code button waits for them. The codes list loads
// separately and never blocks the email step. The 공용 기기 box sits in the "이 기기 설정" line under the email field
// and never changes the step by itself.
// After the email is verified (code, or this browser's remembered device, 10.3 Q53):
//   - restore same-email text saved for seven days, then fill empty fields from the last claim before showing the form.
//   - prefilled personal fields are never saved on the device; late prefill answers are dropped after an email
//     change, clearing basic information, a 공용 기기 change or leaving the screen.
//   - device_verification_lost (remembered device forgotten/expired) or a public-device switch that cleared a device
//     verification → back to the code; non-personal content stays, prefilled personal fields are cleared.
import { useEffect, useRef, useState } from "react";
import { PATHS } from "@shared/urls";
import { finishTiming, startTiming } from "../../lib/performance";
import { call, ApiError } from "./lib/api";
import { AppHeader, Button, Icon, LinkButton, Notice, PageTitle } from "../../ui";
import { warmOcr } from "./lib/ocrWarm";
import { createDraftPreparer, ensureAnonymous, newPrepareRequestId, type DraftPreparer, type PrepPhase } from "./lib/anon";
import { loadPublicCodes, type PubCommittee } from "./lib/codes";
import { emptyForm, newReceipt, textOnly, type UiFile, type UiForm } from "./lib/formModel";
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
import type { ConflictKind } from "./components/ReceiptCard";
import { conflictKindsByCard, invalidFormTargets, submitErrorText, unavailableFormTargets, type SubmitResult } from "./lib/submitResult";
import { useClaimStageFocus, type ClaimFocus } from "./lib/useClaimStageFocus";
import { getAttachmentState } from "./lib/upload";
import { rebindReview, reviewSnapshot, type ReviewSnapshot } from "./lib/reviewSnapshot";
import { useT, type MsgKey } from "../../i18n";

type NewReview = ReviewSnapshot & { payeeKey: string | null };

type Step = "email" | "preparing-form" | "blocked" | "form" | "review" | "done";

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
  const t = useT();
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
  const [notice, setNotice] = useState<MsgKey | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [formTargets, setFormTargets] = useState<ClaimFocus[]>([]);
  const main = useClaimStageFocus(step, formTargets[0] ?? null);
  const [done, setDone] = useState<{ claimNo: string } | null>(null);
  // 6.9.1 기능 표시: createDraft's ocrAvailable (missing = false: photos are not read).
  const [ocrAvailable, setOcrAvailable] = useState(false);
  const [review, setReview] = useState<NewReview | null>(null);
  const reviewRef = useRef<NewReview | null>(null);
  const reviewedAt = useRef<number | null>(null);
  const submitting = useRef(false);
  const lastWarm = useRef<number | null>(null);
  function selectReview(next: NewReview | null) {
    reviewRef.current = next;
    setReview(next);
  }

  function backToForm(targets: ClaimFocus[] = []) {
    setFormTargets(targets);
    selectReview(null);
    setStep("form");
  }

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
    if (!email || publicDevice || (step !== "form" && step !== "review")) return;
    saveFormText(email, textOnly(forStorage(form, prefilled)));
  }, [form, prefilled, publicDevice, step, email]);

  /** Show the code step again; personal fields filled from the last claim are cleared, the rest stays. */
  function backToCode(reason: "lost" | "public") {
    prefillGen.current++;
    roundRef.current++;
    const c = clearPrefill(formRef.current, prefilledRef.current, { personalOnly: true });
    setForm(c.form);
    setPrefilled(c.rest);
    if (!reviewRef.current) setConfirmedKey(null);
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

  async function onVerified(res: EmailVerifiedResult) {
    if (!draftId) return;
    const started = startTiming();
    setStep("preparing-form");
    prefillGen.current++;
    const gen = prefillGen.current;
    let base = formRef.current;
    let snap = prefilledRef.current;
    // A different email: what was filled for the previous one goes; the new one is filled afresh.
    if (everVerified.current && emailKey(res.email) !== emailKey(email)) {
      selectReview(null);
      setConfirmedKey(null);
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
    setEmail(res.email);
    setReverify(null);
    const requestPrefill = () => Promise.allSettled([
      call<{ prefill: ClaimantPrefill | null }>("getClaimantPrefill", { draftId }).finally(() => finishTiming("claim-prefill", started)),
    ]);
    const frozen = reviewRef.current;
    const prefillRequest = frozen ? null : requestPrefill();
    const [eligibility] = await Promise.allSettled([call<{ blocked: boolean }>("checkClaimantEligibility", { draftId })]);
    if (gen !== prefillGen.current) return;
    if (eligibility.status === "rejected" && isLost(eligibility.reason)) return backToCode("lost");
    if (eligibility.status === "fulfilled" && eligibility.value.blocked) {
      selectReview(null);
      setStep("blocked");
      return;
    }

    if (frozen) {
      try {
        const attachments = await getAttachmentState(draftId);
        if (gen !== prefillGen.current) return;
        const rebound = rebindReview(frozen, attachments);
        if (rebound) {
          selectReview(rebound);
          setStep("review");
          return;
        }
      } catch (e) {
        if (gen !== prefillGen.current) return;
        if (isLost(e)) return backToCode("lost");
      }
      setNotice("form.attachmentMismatch");
    }

    const [lastClaim] = await (prefillRequest ?? requestPrefill());
    if (gen !== prefillGen.current) return;
    if (lastClaim.status === "rejected" && isLost(lastClaim.reason)) return backToCode("lost");
    const prefill = lastClaim.status === "fulfilled" ? lastClaim.value.prefill : null;
    if (prefill?.committeeCode && codesState === "loading") {
      // Share the request started on page entry so a preselected category already has its options on first render.
      await loadPublicCodes().catch(() => undefined);
      if (gen !== prefillGen.current) return;
    }
    if (prefill) {
      const { form: filledForm, filled } = applyPrefill(base, prefill);
      base = filledForm;
      if (hasSnapshot(filled)) snap = mergeSnapshots(snap, filled);
    } else if (!frozen && lastClaim.status === "rejected") {
      setNotice("new.prefillUnavailable");
    }
    selectReview(null);
    setForm(base);
    setPrefilled(snap);
    finishTiming("claim-form-ready", started);
    setStep("form");
    window.scrollTo({ top: 0 });
  }

  function clearPrefilled() {
    prefillGen.current++;
    setForm(clearPrefill(formRef.current, prefilledRef.current).form);
    setPrefilled(null);
    setConfirmedKey(null);
  }

  const confirmKey = review?.payeeKey;
  const confirmed = !!confirmKey && confirmedKey === confirmKey;

  async function submit() {
    if (!draftId || !review || (confirmKey && !confirmed) || submitting.current) return;
    submitting.current = true;
    if (reviewedAt.current !== null) finishTiming("review-to-submit", reviewedAt.current);
    reviewedAt.current = null;
    const submittedAt = startTiming();
    setBusy(true);
    setSubmitError(null);
    try {
      const r = await call<SubmitResult>("submitClaim", { draftId, form: review.payload, expectedDraftVersion: review.version });
      if (r.ok) {
        prefillGen.current++;
        clearFormText();
        setDone({ claimNo: r.claimNo });
        setStep("done");
        window.scrollTo({ top: 0 });
        return;
      }
      if (r.reason === "duplicate") {
        setConflicts(conflictKindsByCard<ConflictKind>(r.conflicts));
        setNotice("c.dupNotice");
        backToForm(r.conflicts.map(({ receiptId }) => ({ receiptId })));
      } else {
        setSubmitError(t("c.dupLimit"));
      }
    } catch (e) {
      if (isLost(e)) return backToCode("lost");
      if (e instanceof ApiError && e.reason === "claimant_blocked") {
        selectReview(null);
        return setStep("blocked");
      }
      if (e instanceof ApiError && e.reason === "draft_changed") {
        setNotice("form.attachmentMismatch");
        return backToForm();
      }
      if (e instanceof ApiError && e.reason === "item_unavailable") {
        const items = e.details?.items ?? [];
        setBadItems(new Set(items.map((x: { itemCode: string }) => x.itemCode)));
        setNotice("c.itemUnavailable");
        return backToForm(unavailableFormTargets(items, review.form));
      }
      if (e instanceof ApiError && e.reason === "form_invalid") {
        setFormError(submitErrorText(e, t));
        const targets = invalidFormTargets(e);
        return backToForm(targets.filter((target) => target.fieldId || target.receiptId));
      }
      setSubmitError(submitErrorText(e, t));
    } finally {
      finishTiming("claim-submit", submittedAt);
      submitting.current = false;
      setBusy(false);
    }
  }

  const openFile = (f: UiFile) => f.previewUrl && window.open(f.previewUrl, "_blank", "noopener");

  const clearPrefillAction = hasSnapshot(prefilled) ? (
    <div className="row">
      <span className="spacer" />
      <Button variant="text" onClick={clearPrefilled}>{t("new.clear")}</Button>
    </div>
  ) : null;

  return (
    <>
      {/* 작성 중에는 로고를 링크로 만들지 않는다 (8.0). */}
      <AppHeader linkTo={step === "done" ? PATHS.home : undefined} />
      <main ref={main} className="page narrow claimant-page">
        {step !== "done" && (
          <PageTitle sub={step === "form" ? t("c.requiredHint") : undefined}>
            {step === "review" ? t("new.reviewTitle") : t("new.title")}
          </PageTitle>
        )}
        <KakaoNotice />

        {step === "email" && (
          <>
            {reverify && (
              <Notice tone="warn" live>
                {reverify === "lost"
                  ? t("new.lost")
                  : t("new.public")}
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
        {step === "preparing-form" && <Notice tone="info" live loading>{t("new.prefillLoading")}</Notice>}
        {draftId && step === "blocked" && <BlockedNotice draftId={draftId} />}
        {step === "form" && (formError || notice) && (
          <Notice id="claim-return-notice" tone={formError ? "error" : "warn"} live>{formError ?? (notice && t(notice))}</Notice>
        )}
        {step === "form" && codesState !== "ok" && (
          <Notice tone={codesState === "error" ? "error" : "info"} live>
            {codesState === "loading" ? (
              t("new.codesLoading")
            ) : (
              <>
                {t("new.codesError")}{" "}
                <Button variant="text" className="small-text inline" onClick={loadCodes}>{t("c.retry")}</Button>
              </>
            )}
          </Notice>
        )}
        {/* Kept mounted (hidden) on the review step so auto-read and own-claim state survive [고치기]. */}
        {draftId && (step === "form" || step === "review" || ((step === "email" || step === "preparing-form") && review)) && (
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
              editing={step === "form"}
              revealReceipts={formTargets}
              publicDevice={publicDevice}
              onNext={(next, duplicates, attachmentState) => {
                const payeeKey = needsPayeeConfirm(next, prefilledRef.current) ? payeeConfirmKey(next) : null;
                selectReview({ ...reviewSnapshot(next, duplicates, attachmentState), payeeKey });
                setSubmitError(null);
                setNotice(null);
                setFormError(null);
                setFormTargets([]);
                setStep("review");
                reviewedAt.current = startTiming();
                if (lastWarm.current === null || reviewedAt.current - lastWarm.current >= 5 * 60 * 1000) {
                  lastWarm.current = reviewedAt.current;
                  void call("submitClaim", { mode: "warm", draftId }).catch(() => undefined);
                }
                window.scrollTo({ top: 0 });
              }}
              nextLabel={t("c.toReview")}
              ocrAvailable={ocrAvailable}
              top={clearPrefillAction}
              beforeBar={<DeviceSettings publicDevice={publicDevice} onPublicDeviceChange={togglePublic} />}
            />
          </div>
        )}
        {step === "review" && review && (
          <ReviewPanel
            form={review.form}
            codes={codes}
            busy={busy}
            submitLabel={t("new.submit")}
            onBack={() => backToForm()}
            onEditReceipt={(receiptId) => backToForm([{ receiptId }])}
            onSubmit={() => void submit()}
            error={submitError}
            ownDup={review.ownDup}
            payeeConfirm={confirmKey ? { checked: confirmed, onChange: (c) => setConfirmedKey(c ? confirmKey : null) } : null}
          />
        )}
        {step === "done" && done && (
          <section className="done-card" aria-labelledby="done-title">
            <span className="done-icon" aria-hidden="true">
              <Icon name="check" />
            </span>
            <h1 id="done-title">{t("new.done")}</h1>
            <p className="done-label">{t("c.claimNo")}</p>
            <p className="total-big">{done.claimNo}</p>
            <p className="done-sub">{t("new.doneSub")}</p>
            <div className="done-actions">
              <LinkButton to={PATHS.claimView}>{t("home.view")}</LinkButton>
              <LinkButton variant="text" to={PATHS.home}>{t("c.home")}</LinkButton>
            </div>
          </section>
        )}
      </main>
    </>
  );
}

/** Preparation status (8.1): announced to screen readers; no cause is asserted. */
function PrepStatus({ phase, onRetry }: { phase: PrepPhase; onRetry: () => void }) {
  const t = useT();
  const text =
    phase === "preparing"
      ? t("prep.preparing")
      : phase === "slow"
        ? t("prep.slow")
        : phase === "stalled"
          ? t("prep.stalled")
          : phase === "error"
            ? t("prep.error")
            : "";
  return (
    <div role="status" aria-live="polite" className="prep-status">
      {text && <p>{text}</p>}
      {(phase === "stalled" || phase === "error") && <Button onClick={onRetry}>{t("c.retry")}</Button>}
    </div>
  );
}
