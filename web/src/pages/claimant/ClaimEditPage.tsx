// /claim/edit#t=<edit token> — 반려된 청구의 수정과 다시 제출 (design.md 6.6, 8.3.4 ③④).
// The email is always re-checked with a code (8.1: 수정·취소는 늘 코드로 확인; mode "revision"), then the same form
// as a new claim (filled with this claim's values; no prefill, nothing saved on the device).
import { useEffect, useState } from "react";
import { warmOcr } from "./lib/ocrWarm";
import { PATHS } from "@shared/urls";
import { AppHeader, Icon, LinkButton, Notice, PageTitle, Section } from "../../ui";
import { call, ApiError } from "../../lib/api";
import { useHashToken } from "./lib/hashToken";
import { ensureAnonymous, StaffSessionError } from "./lib/anon";
import { loadPublicCodes, type PubCommittee } from "./lib/codes";
import { centsToInput, emptyAddress, newKey, toServerForm, type OwnCheckResult, type UiAddress, type UiFile, type UiForm } from "./lib/formModel";
import { STAGE_TEXT } from "./lib/labels";
import { EmailVerify, type EmailVerifiedResult } from "./components/EmailVerify";
import { ClaimForm } from "./components/ClaimForm";
import { ReviewPanel } from "./components/ReviewPanel";
import { KakaoNotice } from "./components/KakaoNotice";
import { StaffNotice } from "./components/StaffNotice";
import { RequestLinks } from "./components/RequestLinks";
import type { ConflictKind } from "./components/ReceiptCard";
import { submitErrorText, type SubmitResult } from "./lib/submitResult";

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

type Step = "email" | "form" | "review" | "reverify" | "done";

export default function ClaimEditPage() {
  const token = useHashToken();
  const [start, setStart] = useState<Start | null>(null);
  const [startErr, setStartErr] = useState<string | null>(null);
  const [codes, setCodes] = useState<PubCommittee[]>([]);
  const [info, setInfo] = useState<ForEdit | null>(null);
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<Step>("email");
  const [form, setForm] = useState<UiForm | null>(null);
  const [conflicts, setConflicts] = useState<Record<string, ConflictKind[]>>({});
  const [badItems, setBadItems] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [doneRound, setDoneRound] = useState<number | null>(null);
  const [ownDup, setOwnDup] = useState<Record<string, OwnCheckResult | null>>({});
  // The latest answer wins: getClaimForEdit after startClaimRevision (both carry the same ocrAvailable meaning).
  const ocrAvailable = (info ? info.ocrAvailable : start?.ocrAvailable) === true;
  const editDraftId = (start as { draftId?: string } | null | undefined)?.draftId;
  useEffect(() => {
    warmOcr(editDraftId, ocrAvailable);
  }, [editDraftId, ocrAvailable]);

  useEffect(() => {
    if (!token) return setStartErr("수정 링크가 없습니다. 반려 메일의 [수정해서 다시 제출] 링크로 들어와 주세요.");
    (async () => {
      try {
        await ensureAnonymous();
        const [s, c] = await Promise.all([call<Start>("startClaimRevision", { token }), loadPublicCodes()]);
        setStart(s);
        setCodes(c);
      } catch (e) {
        setStartErr(e instanceof StaffSessionError ? "staff" : e instanceof ApiError ? e.message : "지금은 열 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
      }
    })();
  }, [token]);

  async function onVerified(res: EmailVerifiedResult) {
    setEmail(res.email);
    if (step === "reverify") return void submit();
    try {
      const d = await call<ForEdit>("getClaimForEdit", { draftId: start!.draftId });
      setInfo(d);
      setForm(toUiForm(d));
      setBadItems(new Set(d.unavailableItemCodes));
      setStep("form");
    } catch (e) {
      setStartErr(e instanceof ApiError ? e.message : "수정 내용을 불러오지 못했습니다.");
    }
  }

  async function submit() {
    if (!start || !form) return;
    setBusy(true);
    setSubmitError(null);
    try {
      const r = await call<SubmitResult>("resubmitClaim", { draftId: start.draftId, form: toServerForm(form) });
      if (r.ok) {
        setDoneRound(r.round);
        return setStep("done");
      }
      if (r.reason === "duplicate") {
        const m: Record<string, ConflictKind[]> = {};
        r.conflicts.forEach((c) => (m[c.receiptId] = [...(m[c.receiptId] ?? []), c.kind as ConflictKind]));
        setConflicts(m);
        setNotice("이미 청구된 영수증과 겹치는 카드가 있습니다. 표시된 카드를 확인해 주세요.");
        return setStep("form");
      }
      setSubmitError("제출이 여러 번 거부되어 더 진행할 수 없습니다. 재정부에 문의해 주세요.");
      setStep("review");
    } catch (e) {
      if (e instanceof ApiError && e.reason === "reverify_required") return setStep("reverify");
      if (e instanceof ApiError && e.reason === "item_unavailable") {
        setBadItems(new Set((e.details?.items ?? []).map((x: { itemCode: string }) => x.itemCode)));
        setNotice("사용이 중지된 항목이 있습니다. 표시된 영수증의 항목을 다시 골라 주세요.");
        return setStep("form");
      }
      setSubmitError(submitErrorText(e));
      setStep("review");
    } finally {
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
      <main className="page narrow claimant-page">
        {step !== "done" && (
          <PageTitle sub={step === "form" ? "(선택)이 없는 칸은 꼭 채워 주세요" : undefined}>청구서 수정해서 다시 제출</PageTitle>
        )}
        <KakaoNotice />
        {startErr === "staff" && <StaffNotice />}
        {startErr && startErr !== "staff" && (
          <>
            <Notice tone="error" live>{startErr}</Notice>
            <RequestLinks title="새 링크 받기" />
          </>
        )}
        {start && step !== "done" && (
          <Section className="revision-info" aria-label="반려 정보">
            <p className="revision-head">청구 번호 <strong>{start.claimNo}</strong> · 지금 {start.round}회차가 반려되었습니다</p>
            {info?.rejection && (
              <Notice tone="error" title={`${STAGE_TEXT[info.rejection.stage] ?? ""} 반려 사유`} className="rejection-box">
                <p className="pre-wrap">{info.rejection.reason}</p>
              </Notice>
            )}
            {start.lastChance && (
              <Notice tone="warn">
                <strong>다음 제출이 마지막 기회입니다.</strong>
              </Notice>
            )}
          </Section>
        )}
        {start && (step === "email" || step === "reverify") && (
          <>
            {step === "reverify" && <Notice tone="warn" live>수표 수취인이나 주소가 바뀌어 이메일을 한 번 더 확인합니다.</Notice>}
            <EmailVerify key={step} mode="revision" draftId={start.draftId} maskedEmail={start.maskedEmail} onVerified={(r) => void onVerified(r)} />
          </>
        )}
        {notice && step === "form" && <Notice tone="warn">{notice}</Notice>}
        {/* Kept mounted (hidden) on the review step so auto-read and own-claim state survive [고치기]. */}
        {start && form && (step === "form" || step === "review") && (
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
              onKeptFilesChanged={(keptFileIds) => void call("updateRevisionFiles", { draftId: start.draftId, keptFileIds }).catch(() => undefined)}
              onNext={() => {
                setStep("review");
                window.scrollTo({ top: 0 });
              }}
              nextLabel="확인 화면으로"
              ocrAvailable={ocrAvailable}
              onOwnDupChange={setOwnDup}
            />
          </div>
        )}
        {form && step === "review" && (
          <ReviewPanel form={form} codes={codes} busy={busy} submitLabel="다시 제출하기" onBack={() => setStep("form")} onSubmit={() => void submit()} error={submitError} ownDup={ownDup} />
        )}
        {step === "done" && (
          <section className="done-card" aria-labelledby="done-title">
            <span className="done-icon" aria-hidden="true">
              <Icon name="check" />
            </span>
            <h1 id="done-title">다시 제출했습니다 ({doneRound}회차)</h1>
            {start && (
              <>
                <p className="done-label">청구 번호</p>
                <p className="total-big">{start.claimNo}</p>
              </>
            )}
            <p className="done-sub">부장부터 다시 결재합니다.</p>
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
