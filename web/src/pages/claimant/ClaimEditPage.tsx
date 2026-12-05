// /claim/edit#t=<edit token> — 반려된 청구의 수정과 다시 제출 (design.md 6.6, 8.3.4 ③④).
// The email is always re-checked with a code (8.1: 수정·취소는 늘 코드로 확인; mode "revision"), then the same form
// as a new claim (filled with this claim's values; no prefill, nothing saved on the device).
import { useEffect, useRef, useState } from "react";
import { warmOcr } from "./lib/ocrWarm";
import { PATHS } from "@shared/urls";
import { AppHeader, Icon, LinkButton, Notice, PageTitle, Section } from "../../ui";
import { finishTiming, startTiming } from "../../lib/performance";
import { call, ApiError } from "./lib/api";
import { useHashToken } from "./lib/hashToken";
import { ensureAnonymous } from "./lib/anon";
import { loadPublicCodes, type PubCommittee } from "./lib/codes";
import { centsToInput, emptyAddress, newKey, type UiAddress, type UiFile, type UiForm } from "./lib/formModel";
import { stageText } from "./lib/labels";
import { EmailVerify, type EmailVerifiedResult } from "./components/EmailVerify";
import { ClaimForm } from "./components/ClaimForm";
import { ReviewPanel } from "./components/ReviewPanel";
import { KakaoNotice } from "./components/KakaoNotice";
import { RequestLinks } from "./components/RequestLinks";
import type { ConflictKind } from "./components/ReceiptCard";
import { conflictKindsByCard, invalidFormTargets, submitErrorText, unavailableFormTargets, type SubmitResult } from "./lib/submitResult";
import { useClaimStageFocus, type ClaimFocus } from "./lib/useClaimStageFocus";
import { getAttachmentState } from "./lib/upload";
import { rebindReview, reviewSnapshot, type ReviewSnapshot } from "./lib/reviewSnapshot";
import { useT, type MsgKey } from "../../i18n";
import { errorMessage } from "../../i18n/errors";

interface Start {
  draftId: string;
  maskedEmail: string;
  claimNo: string;
  round: number;
  lastChance: boolean;
  /** 6.9.1 기능 표시 (missing = false). */
  ocrAvailable?: boolean;
}

interface ForEdit {
  ocrAvailable?: boolean;
  claimNo: string;
  round: number;
  lastChance: boolean;
  rejection: { stage: string; reason: string } | null;
  restored?: { reason: string } | null;
  committeeCode: string;
  departmentCode: string;
  entries: {
    receiptId: string;
    receiptDate: string;
    merchant: string | null;
    noMerchant: boolean;
    receiptAmountCents: number;
    claimedCents: number;
    partialReason: string | null;
    duplicateException: { reason: string } | null;
    allocations: { itemCode: string; description: string; amountCents: number }[];
    files: { fileId: string; contentType: string | null; sizeBytes: number | null }[];
  }[];
  unavailableItemCodes: string[];
  claimant: { nameKo: string; nameEn: string; email: string; delivery: "pickup" | "mail"; phone: string; address: Partial<UiAddress> | null };
  payee: { nameEn: string; address: Partial<UiAddress> | null } | null;
}

const toUiAddress = (a: Partial<UiAddress> | null | undefined): UiAddress => ({ ...emptyAddress(), ...(a ?? {}), line2: a?.line2 ?? "" });

function toUiForm(d: ForEdit): UiForm {
  return {
    committeeCode: d.committeeCode,
    departmentCode: d.departmentCode,
    receipts: d.entries.map((e) => ({
      receiptId: e.receiptId,
      receiptDate: e.receiptDate,
      merchant: e.merchant ?? "",
      noMerchant: e.noMerchant,
      receiptAmount: centsToInput(e.receiptAmountCents),
      files: e.files.map<UiFile>((f) => ({ key: newKey("f"), kind: "existing", fileId: f.fileId, contentType: f.contentType ?? "", sizeBytes: f.sizeBytes ?? 0, status: "done" })),
      allocations: e.allocations.map((a) => ({ key: newKey("a"), itemCode: a.itemCode, description: a.description, amount: centsToInput(a.amountCents) })),
      split: e.allocations.length > 1,
      partial: e.claimedCents < e.receiptAmountCents,
      partialReason: e.partialReason ?? "",
      exceptionReason: e.duplicateException?.reason ?? null,
    })),
    claimant: { nameKo: d.claimant.nameKo, nameEn: d.claimant.nameEn, phone: d.claimant.phone, delivery: d.claimant.delivery, address: toUiAddress(d.claimant.address) },
    payeeOn: !!d.payee,
    payee: { nameEn: d.payee?.nameEn ?? "", address: toUiAddress(d.payee?.address) },
  };
}

const staleReasons = new Set(["revision_stale", "link_round_mismatch", "claim_changed", "link_revoked"]);
const isStale = (e: unknown) => e instanceof ApiError && staleReasons.has(e.reason);

type Step = "email" | "form" | "review" | "reverify" | "done";

export default function ClaimEditPage() {
  const t = useT();
  const token = useHashToken();
  const [start, setStart] = useState<Start | null>(null);
  const [startErr, setStartErr] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [codes, setCodes] = useState<PubCommittee[]>([]);
  const [info, setInfo] = useState<ForEdit | null>(null);
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<Step>("email");
  const [form, setForm] = useState<UiForm | null>(null);
  const [conflicts, setConflicts] = useState<Record<string, ConflictKind[]>>({});
  const [badItems, setBadItems] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [notice, setNotice] = useState<MsgKey | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [formTargets, setFormTargets] = useState<ClaimFocus[]>([]);
  const main = useClaimStageFocus(step, formTargets[0] ?? null);
  const [doneRound, setDoneRound] = useState<number | null>(null);
  const [review, setReview] = useState<ReviewSnapshot | null>(null);
  const [verifyRound, setVerifyRound] = useState(0);
  const submitting = useRef(false);

  function backToForm(targets: ClaimFocus[] = []) {
    setFormTargets(targets);
    setConfirmation(null);
    setReview(null);
    setStep("form");
  }
  // The latest answer wins: getClaimForEdit after startClaimRevision (both carry the same ocrAvailable meaning).
  const ocrAvailable = (info ? info.ocrAvailable : start?.ocrAvailable) === true;
  const editDraftId = (start as { draftId?: string } | null | undefined)?.draftId;
  useEffect(() => {
    warmOcr(editDraftId, ocrAvailable);
  }, [editDraftId, ocrAvailable]);

  useEffect(() => {
    if (!token) return setStartErr(t("edit.noToken"));
    (async () => {
      try {
        await ensureAnonymous();
        const [s, c] = await Promise.all([call<Start>("startClaimRevision", { token }), loadPublicCodes()]);
        setStart(s);
        setCodes(c);
      } catch (e) {
        setStale(isStale(e));
        setStartErr(errorMessage(t, e, "c.cantOpen"));
      }
    })();
  }, [token]);

  async function onVerified(res: EmailVerifiedResult) {
    setEmail(res.email);
    if (step === "reverify" && start && review) {
      try {
        const attachments = await getAttachmentState(start.draftId);
        const rebound = rebindReview(review, attachments);
        if (rebound) {
          setReview(rebound);
          setStep("review");
          return;
        }
      } catch (e) {
        if (e instanceof ApiError && e.reason === "reverify_required") {
          setVerifyRound((n) => n + 1);
          return;
        }
      }
      setNotice("form.attachmentMismatch");
      return backToForm();
    }
    try {
      const d = await call<ForEdit>("getClaimForEdit", { draftId: start!.draftId });
      setInfo(d);
      setForm(toUiForm(d));
      setBadItems(new Set(d.unavailableItemCodes));
      setStep("form");
    } catch (e) {
      setStale(isStale(e));
      setStartErr(errorMessage(t, e, "edit.loadFail"));
    }
  }

  async function submit() {
    if (!start || !review || submitting.current) return;
    submitting.current = true;
    const submittedAt = startTiming();
    setBusy(true);
    setSubmitError(null);
    try {
      const r = await call<SubmitResult>("resubmitClaim", { draftId: start.draftId, form: review.payload, expectedDraftVersion: review.version, ...(confirmation ? { confirmation } : {}) });
      if (r.ok) {
        setDoneRound(r.round);
        return setStep("done");
      }
      if (r.reason === "duplicate") {
        setConflicts(conflictKindsByCard<ConflictKind>(r.conflicts));
        setNotice("c.dupNotice");
        return backToForm(r.conflicts.map(({ receiptId }) => ({ receiptId })));
      }
      setSubmitError(t("c.dupLimit"));
      setStep("review");
    } catch (e) {
      if (e instanceof ApiError && (e.reason === "claim_rejected_meanwhile" || e.reason === "claim_approved_meanwhile")) {
        setConfirmation(typeof e.details?.confirmation === "string" ? e.details.confirmation : null);
        setSubmitError(e.reason === "claim_rejected_meanwhile"
          ? t("edit.changedRejection", { reason: String(e.details?.reasonText ?? "") })
          : t("edit.changedApproval"));
        setStep("review");
        return;
      }
      if (e instanceof ApiError && e.reason === "reverify_required") {
        setVerifyRound((n) => n + 1);
        return setStep("reverify");
      }
      if (isStale(e)) {
        setStale(true);
        setStartErr(submitErrorText(e, t));
        return;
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
      setStep("review");
    } finally {
      finishTiming("claim-resubmit", submittedAt);
      submitting.current = false;
      setBusy(false);
    }
  }

  async function openFile(f: UiFile) {
    if (f.kind === "new") return f.previewUrl && window.open(f.previewUrl, "_blank", "noopener");
    const w = window.open("about:blank", "_blank");
    if (w) w.opener = null;
    try {
      const r = await call<{ url: string }>("getMyReceiptUrl", { draftId: start!.draftId, fileId: f.fileId });
      if (w) w.location.href = r.url;
    } catch {
      w?.close();
    }
  }

  return (
    <>
      {/* 수정 중에는 로고를 링크로 만들지 않는다 (8.0). */}
      <AppHeader linkTo={step === "done" ? PATHS.home : undefined} />
      <main ref={main} className="page narrow claimant-page">
        {step !== "done" && (
          <PageTitle sub={step === "form" ? t("c.requiredHint") : undefined}>{t(step === "review" ? "new.reviewTitle" : "edit.title")}</PageTitle>
        )}
        <KakaoNotice />
        {startErr && (
          <>
            <Notice tone="error" live>{startErr}</Notice>
            {stale ? <LinkButton to={PATHS.claimView}>{t("view.title")}</LinkButton> : <RequestLinks title={t("c.newLinks")} />}
          </>
        )}
        {start && step !== "done" && (
          <Section className="revision-info" aria-label={t("edit.aria")}>
            <p className="revision-head">{t("c.claimNo")} <strong>{start.claimNo}</strong> · {t("c.round", { n: start.round })}</p>
            {info?.rejection && (
              <Notice tone="error" title={t("edit.reasonTitle", { stage: stageText(info.rejection.stage, t) })} className="rejection-box">
                <p className="pre-wrap">{info.rejection.reason}</p>
              </Notice>
            )}
            {info?.restored && (
              <Notice tone="warn" title={t("det.restored")}>
                <p className="pre-wrap">{info.restored.reason}</p>
              </Notice>
            )}
            {start.lastChance && (
              <Notice tone="warn">
                <strong>{t("c.lastChance")}</strong>
              </Notice>
            )}
          </Section>
        )}
        {!stale && start && (step === "email" || step === "reverify") && (
          <>
            {step === "reverify" && <Notice tone="warn" live>{t("edit.reverify")}</Notice>}
            <EmailVerify key={verifyRound} mode="revision" draftId={start.draftId} maskedEmail={start.maskedEmail} onVerified={(r) => void onVerified(r)} />
          </>
        )}
        {step === "form" && (formError || notice) && (
          <Notice id="claim-return-notice" tone={formError ? "error" : "warn"} live>{formError ?? (notice && t(notice))}</Notice>
        )}
        {/* Kept mounted (hidden) on the review step so auto-read and own-claim state survive [고치기]. */}
        {!stale && start && form && (step === "form" || step === "review" || step === "reverify") && (
          <div hidden={step !== "form"}>
            <ClaimForm
              draftId={start.draftId}
              codes={codes}
              form={form}
              setForm={setForm as React.Dispatch<React.SetStateAction<UiForm>>}
              serverConflicts={conflicts}
              serverUnavailableItems={badItems}
              email={email}
              onOpenFile={openFile}
              editing={step === "form"}
              revealReceipts={formTargets}
              revision
              onNext={(next, duplicates, attachmentState) => {
                setReview(reviewSnapshot(next, duplicates, attachmentState));
                setSubmitError(null);
                setNotice(null);
                setFormError(null);
                setFormTargets([]);
                setStep("review");
                window.scrollTo({ top: 0 });
              }}
              nextLabel={t("c.toReview")}
              ocrAvailable={ocrAvailable}
            />
          </div>
        )}
        {!stale && review && step === "review" && (
          <ReviewPanel
            form={review.form}
            codes={codes}
            busy={busy}
            submitLabel={t("edit.submit")}
            onBack={() => backToForm()}
            onEditReceipt={(receiptId) => backToForm([{ receiptId }])}
            onSubmit={() => void submit()}
            error={submitError}
            ownDup={review.ownDup}
          />
        )}
        {step === "done" && (
          <section className="done-card" aria-labelledby="done-title">
            <span className="done-icon" aria-hidden="true">
              <Icon name="check" />
            </span>
            <h1 id="done-title">{t("edit.done", { n: doneRound ?? "" })}</h1>
            {start && (
              <>
                <p className="done-label">{t("c.claimNo")}</p>
                <p className="total-big">{start.claimNo}</p>
              </>
            )}
            <p className="done-sub">{t("edit.doneSub")}</p>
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
