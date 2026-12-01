// The editable part of the claim form (design.md 8.1 steps 2–6), shared by the new-claim and revision screens.
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { LIMITS } from "@shared/constants";
import { formatCents } from "@shared/money";
import { call } from "../../../lib/api";
import type { PubCommittee } from "../lib/codes";
import {
  formProblems,
  newKey,
  newReceipt,
  ownDupReady,
  ownDupSignature,
  totalCents,
  type OwnCheckResult,
  type UiFile,
  type UiForm,
  type UiReceipt,
} from "../lib/formModel";
import { releaseSlot, uploadReceiptFile } from "../lib/upload";
import { PrepareError } from "../lib/images";
import { errorText } from "../../../lib/errors";
import { ApiError } from "../../../lib/api";
import { ReceiptCard, receiptCardDomId, type ConflictKind } from "./ReceiptCard";
import { useReceiptOcr } from "../lib/useReceiptOcr";
import { OCR_NOTICE_TEXT, OCR_OFF_SAVE_FAILED_TEXT, cardsNeedingConfirm } from "../lib/ocrState";
import { ClaimantSection } from "./ClaimantSection";
import { dropIndex, moveTo } from "../lib/reorder";

interface Props {
  draftId: string;
  codes: PubCommittee[];
  form: UiForm;
  setForm: Dispatch<SetStateAction<UiForm>>;
  serverConflicts: Record<string, ConflictKind[]>;
  serverUnavailableItems?: Set<string>;
  email: string;
  publicDevice: boolean;
  rememberInfo: boolean;
  onRememberInfo: (v: boolean) => void;
  onOpenFile: (f: UiFile) => void;
  /** Revision screen: existing files kept in the round changed (server budget, 6.6). */
  onKeptFilesChanged?: (keptFileIds: string[]) => void;
  onNext: () => void;
  nextLabel: string;
  /** 6.9.1 기능 표시: ocrAvailable from createDraft / startClaimRevision / getClaimForEdit (false or missing: hidden). */
  ocrAvailable?: boolean;
  /** 6.9.1 동의 세대: the page's latest known ocrConsentGen for this draft (survives remounts of this form). */
  ocrConsentGen?: number;
  onOcrConsentGen?: (gen: number) => void;
  /** The current 6.10 own-claim results per card (shown again on the review screen). */
  onOwnDupChange?: (m: Record<string, OwnCheckResult | null>) => void;
}

export function ClaimForm(p: Props) {
  const { form, setForm } = p;
  const [showErrors, setShowErrors] = useState(false);
  const [draftConflicts, setDraftConflicts] = useState<Record<string, ConflictKind[]>>({});
  const committee = p.codes.find((c) => c.code === form.committeeCode);
  const dept = committee?.departments.find((d) => d.code === form.departmentCode);
  const items = dept?.items ?? [];
  const unavailable = useMemo(() => {
    const s = new Set(p.serverUnavailableItems ?? []);
    const valid = new Set(items.map((i) => i.code));
    form.receipts.forEach((r) => r.allocations.forEach((a) => a.itemCode && !valid.has(a.itemCode) && s.add(a.itemCode)));
    return s;
  }, [items, form.receipts, p.serverUnavailableItems]);

  const updateReceipt = (rid: string, fn: (r: UiReceipt) => UiReceipt) =>
    setForm((f) => ({ ...f, receipts: f.receipts.map((r) => (r.receiptId === rid ? fn(r) : r)) }));
  const updateFile = (key: string, patch: Partial<UiFile>) =>
    setForm((f) => ({ ...f, receipts: f.receipts.map((r) => ({ ...r, files: r.files.map((x) => (x.key === key ? { ...x, ...patch } : x)) })) }));

  const keptIds = (f: UiForm) => f.receipts.flatMap((r) => r.files.filter((x) => x.kind === "existing").map((x) => x.fileId!));

  function addFiles(rid: string, files: File[]) {
    for (const file of files) {
      const key = newKey("f");
      updateReceipt(rid, (r) => ({ ...r, files: [...r.files, { key, kind: "new", contentType: file.type, sizeBytes: file.size, status: "uploading" }] }));
      uploadReceiptFile(p.draftId, file)
        .then((u) => updateFile(key, { status: "done", slotId: u.slotId, contentType: u.contentType, sizeBytes: u.sizeBytes, sha256: u.sha256, previewUrl: u.previewUrl, generation: u.generation }))
        .catch((e) => {
          const reason = e instanceof PrepareError ? e.reason : e instanceof ApiError ? e.reason : "upload_failed";
          updateFile(key, { status: "error", error: reason === "upload_failed" ? "올리지 못했습니다. 다시 시도해 주세요." : errorText(reason) });
        });
    }
  }

  function removeFile(rid: string, file: UiFile) {
    if (file.kind === "new" && file.slotId) void releaseSlot(p.draftId, file.slotId);
    if (file.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(file.previewUrl);
    setForm((f) => {
      const next = { ...f, receipts: f.receipts.map((r) => (r.receiptId === rid ? { ...r, files: r.files.filter((x) => x.key !== file.key) } : r)) };
      if (file.kind === "existing") p.onKeptFilesChanged?.(keptIds(next));
      return next;
    });
  }

  function removeReceipt(r: UiReceipt) {
    r.files.forEach((f) => f.kind === "new" && f.slotId && void releaseSlot(p.draftId, f.slotId));
    // Free the removed photos' previews (card delete and [이 영수증 빼기]), like removeFile does.
    const latest = form.receipts.find((x) => x.receiptId === r.receiptId) ?? r;
    new Set([...r.files, ...latest.files].map((f) => f.previewUrl)).forEach((u) => u?.startsWith("blob:") && URL.revokeObjectURL(u));
    setForm((f) => {
      const rest = f.receipts.filter((x) => x.receiptId !== r.receiptId);
      // [이 영수증 빼기] on the only card leaves an empty card to fill in (a claim needs at least one).
      const next = { ...f, receipts: rest.length ? rest : [newReceipt()] };
      if (r.files.some((x) => x.kind === "existing")) p.onKeptFilesChanged?.(keptIds(next));
      return next;
    });
  }

  // 카드 순서 = 출력물의 영수증 순서 (8.1). 위/아래 버튼(휴대폰·키보드)과 끌어서 옮기기가 같은 함수를 쓴다.
  function moveReceipt(rid: string, to: (from: number) => number) {
    setForm((f) => {
      const from = f.receipts.findIndex((x) => x.receiptId === rid);
      if (from < 0) return f;
      const rs = moveTo(f.receipts, from, to(from));
      return rs === f.receipts ? f : { ...f, receipts: rs };
    });
  }
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropMark, setDropMark] = useState<{ rid: string; after: boolean } | null>(null);
  function endDrag() {
    setDragId(null);
    setDropMark(null);
  }
  function dropOn(overRid: string, after: boolean) {
    const src = dragId;
    endDrag();
    if (!src || src === overRid) return;
    const over = form.receipts.findIndex((x) => x.receiptId === overRid);
    if (over < 0) return;
    moveReceipt(src, (from) => dropIndex(from, over, after));
  }

  // 작성 중에는 이 청구서 안의 카드끼리 같은 파일·같은 정보가 있는지 바로 알려 준다 (checkDraftDuplicates).
  const dupInput = JSON.stringify(
    form.receipts.map((r) => ({
      receiptId: r.receiptId,
      receiptDate: r.receiptDate,
      merchant: r.noMerchant ? null : r.merchant,
      noMerchant: r.noMerchant,
      receiptAmount: r.receiptAmount,
      fileHashes: r.files.filter((f) => f.sha256).map((f) => f.sha256!),
      // 예외 사유가 있으면 서버가 제출 때와 같은 규칙으로 판단한다 (duplicates/inClaim).
      exceptionReason: r.exceptionReason,
    })),
  );
  useEffect(() => {
    const receipts = JSON.parse(dupInput) as { receiptDate: string; receiptAmount: string; fileHashes: string[] }[];
    if (receipts.length < 2) {
      setDraftConflicts({});
      return;
    }
    const t = setTimeout(() => {
      call<{ conflicts: { receiptId: string; kind: ConflictKind }[] }>("checkDraftDuplicates", { draftId: p.draftId, receipts })
        .then((r) => {
          const m: Record<string, ConflictKind[]> = {};
          r.conflicts.forEach((c) => (m[c.receiptId] = [...(m[c.receiptId] ?? []), c.kind]));
          setDraftConflicts(m);
        })
        .catch(() => undefined);
    }, 800);
    return () => clearTimeout(t);
  }, [dupInput, p.draftId]);

  // 6.10 본인 청구 중복 확인: 1 second after a card's date, amount and merchant (or [상호 없음]) are all filled or
  // changed, compare it with this e-mail's own earlier claims. Results are kept per card signature, so a changed
  // card shows nothing until its new result arrives; unchanged cards are not sent again.
  const [ownResults, setOwnResults] = useState<Record<string, { sig: string; res: OwnCheckResult }>>({});
  const [ownOff, setOwnOff] = useState(false);
  const ownRef = useRef(ownResults);
  ownRef.current = ownResults;
  const ownInput = JSON.stringify(
    form.receipts.filter(ownDupReady).map((r) => ({
      cardId: r.receiptId,
      receiptDate: r.receiptDate,
      receiptAmount: r.receiptAmount.trim(),
      merchant: r.noMerchant ? null : r.merchant.trim(),
      noMerchant: r.noMerchant,
      sig: ownDupSignature(r),
    })),
  );
  useEffect(() => {
    if (ownOff) return;
    const cards = (JSON.parse(ownInput) as { cardId: string; sig: string }[]).filter((c) => ownRef.current[c.cardId]?.sig !== c.sig);
    if (!cards.length) return;
    const batch = cards.slice(0, LIMITS.receiptsPerClaim);
    const t = setTimeout(() => {
      call<{ enabled: boolean; results: OwnCheckResult[] }>("checkOwnDuplicates", {
        draftId: p.draftId,
        cards: batch.map(({ sig: _sig, ...c }) => c),
      })
        .then((r) => {
          if (!r.enabled) return setOwnOff(true);
          setOwnResults((m) => {
            const next = { ...m };
            for (const c of batch) {
              const res = r.results.find((x) => x.cardId === c.cardId);
              if (res) next[c.cardId] = { sig: c.sig, res };
            }
            return next;
          });
        })
        .catch(() =>
          // Not checked now (limits, network): say so; the server checks again at submit.
          setOwnResults((m) => {
            const next = { ...m };
            for (const c of batch) next[c.cardId] = { sig: c.sig, res: { cardId: c.cardId, status: "unchecked", matches: [], more: null, partial: true } };
            return next;
          }),
        );
    }, 1000);
    return () => clearTimeout(t);
  }, [ownInput, ownOff, p.draftId]);
  const ownFor = (r: UiReceipt) => {
    const x = ownResults[r.receiptId];
    return x && x.sig === ownDupSignature(r) && ownDupReady(r) ? x.res : null;
  };

  // Report the current own-claim notice per card (the review screen shows it next to the [계속 청구] reason).
  const ownReport = JSON.stringify(form.receipts.map((r) => [r.receiptId, ownFor(r)]));
  useEffect(() => {
    p.onOwnDupChange?.(Object.fromEntries(JSON.parse(ownReport) as [string, OwnCheckResult | null][]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownReport]);

  // 6.9 receipt auto-read (off by default; nothing is sent before [켜기] in this draft).
  const ocr = useReceiptOcr({
    draftId: p.draftId,
    available: !!p.ocrAvailable,
    publicDevice: p.publicDevice,
    form,
    setForm,
    consentGen: p.ocrConsentGen,
    onConsentGen: p.onOcrConsentGen,
  });
  const toConfirm = cardsNeedingConfirm(form);
  const [confirmMsg, setConfirmMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!toConfirm.length) setConfirmMsg(null);
  }, [toConfirm.length]);

  const problems = formProblems(form);
  const total = totalCents(form);
  const conflictsFor = (rid: string) => [...new Set([...(p.serverConflicts[rid] ?? []), ...(draftConflicts[rid] ?? [])])];

  return (
    <div className="stack has-action-bar">
      <section className="card stack" aria-label="분류">
        <h2 style={{ margin: 0 }}>분류</h2>
        <div className="field">
          <label htmlFor="cl-committee">위원회</label>
          <select id="cl-committee" value={form.committeeCode} onChange={(e) => setForm((f) => ({ ...f, committeeCode: e.target.value, departmentCode: "" }))}>
            <option value="">위원회를 고르세요</option>
            {p.codes.map((c) => (
              <option key={c.code} value={c.code}>{c.name}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="cl-dept">부서</label>
          <select id="cl-dept" value={form.departmentCode} disabled={!committee} onChange={(e) => setForm((f) => ({ ...f, departmentCode: e.target.value }))}>
            <option value="">{committee ? "부서를 고르세요" : "먼저 위원회를 고르세요"}</option>
            {committee?.departments.map((d) => (
              <option key={d.code} value={d.code}>{d.name}</option>
            ))}
          </select>
        </div>
      </section>

      {ocr.available && (
        <section className="card stack ocr-switch" aria-label="사진 자동 읽기">
          <label className="row">
            <input
              type="checkbox"
              role="switch"
              aria-checked={ocr.on}
              checked={ocr.on}
              disabled={ocr.busy || (ocr.offFailed && !ocr.on)}
              onChange={(e) => (e.target.checked ? ocr.openPrompt() : ocr.turnOff())}
            />
            사진 자동 읽기 {ocr.on ? "(켜짐)" : "(꺼짐)"}
          </label>
          <p className="muted" style={{ margin: 0 }}>
            켜면 올린 사진에서 날짜·금액·상호를 읽어 빈 칸을 채웁니다. 채운 값은 사진과 확인해야 제출됩니다.
          </p>
          {ocr.prompt && !ocr.on && (
            <div className="ocr-notice" role="dialog" aria-label="사진 자동 읽기 안내">
              <p style={{ margin: "0 0 0.5rem" }}>{OCR_NOTICE_TEXT}</p>
              <div className="row">
                <button type="button" className={ocr.highlight ? "btn primary" : "btn"} disabled={ocr.busy || ocr.offFailed} onClick={ocr.turnOn}>
                  켜기
                </button>
                <button type="button" className="btn" disabled={ocr.busy} onClick={ocr.turnOff}>
                  끄기
                </button>
              </div>
            </div>
          )}
          {ocr.message && <p className="warn" style={{ margin: 0 }}>{ocr.message}</p>}
          {ocr.offFailed && (
            <p className="warn" role="alert" style={{ margin: 0 }}>
              {OCR_OFF_SAVE_FAILED_TEXT}
            </p>
          )}
        </section>
      )}

      {form.receipts.map((r, i) => (
        <ReceiptCard
          key={r.receiptId}
          index={i}
          count={form.receipts.length}
          receipt={r}
          items={items}
          conflicts={conflictsFor(r.receiptId)}
          unavailableItems={unavailable}
          showErrors={showErrors}
          onChange={(nr) => updateReceipt(r.receiptId, () => nr)}
          onRemove={() => removeReceipt(r)}
          onMove={(d) => moveReceipt(r.receiptId, (from) => from + d)}
          dragging={dragId === r.receiptId}
          dropMark={dragId && dragId !== r.receiptId && dropMark?.rid === r.receiptId ? (dropMark.after ? "after" : "before") : null}
          onCardDragStart={() => setDragId(r.receiptId)}
          onCardDragOver={(after) =>
            setDropMark((m) => (m?.rid === r.receiptId && m.after === after ? m : { rid: r.receiptId, after }))
          }
          onCardDrop={(after) => dropOn(r.receiptId, after)}
          onCardDragEnd={endDrag}
          onAddFiles={(fs) => addFiles(r.receiptId, fs)}
          onRemoveFile={(f) => removeFile(r.receiptId, f)}
          onOpenFile={p.onOpenFile}
          ownDup={ownFor(r)}
          onDropReceipt={() => removeReceipt(r)}
          ocr={
            ocr.available
              ? {
                  now: ocr.now,
                  on: ocr.on,
                  onConfirm: () => ocr.confirm(r.receiptId),
                  onApply: (f) => ocr.apply(r.receiptId, f),
                  onRetry: () => ocr.retry(r.receiptId),
                  onRenew: () => ocr.renew(r.receiptId),
                }
              : null
          }
        />
      ))}
      {form.receipts.length < LIMITS.receiptsPerClaim && (
        <button className="btn big" onClick={() => setForm((f) => ({ ...f, receipts: [...f.receipts, newReceipt()] }))}>
          + 영수증 추가
        </button>
      )}

      <ClaimantSection
        form={form}
        onChange={(f) => setForm(f)}
        email={p.email}
        publicDevice={p.publicDevice}
        rememberInfo={p.rememberInfo}
        onRememberInfo={p.onRememberInfo}
      />

      {showErrors && problems.length > 0 && (
        <div className="card">
          {problems.map((t) => (
            <p key={t} className="error" style={{ margin: "0.2rem 0" }}>{t}</p>
          ))}
        </div>
      )}

      {confirmMsg && (
        <div className="card warn" role="alert">
          {confirmMsg}
        </div>
      )}

      <div className="action-bar claim-total-bar">
        <div className="claim-total">
          영수증 {form.receipts.length}개 · 청구 합계 <strong>{formatCents(total)}</strong>
        </div>
        <button
          className="btn primary"
          onClick={() => {
            // 6.9.1 제출 전 막기: auto-read values still to be checked stop here and the first such card gets focus.
            if (toConfirm.length) {
              setConfirmMsg(`확인이 필요한 영수증 ${toConfirm.length}개`);
              const el = document.getElementById(receiptCardDomId(toConfirm[0].receiptId));
              el?.scrollIntoView({ behavior: "smooth", block: "start" });
              el?.focus({ preventScroll: true });
              return;
            }
            setShowErrors(true);
            if (!problems.length && !unavailable.size) p.onNext();
            else window.scrollTo({ top: 0, behavior: "smooth" });
          }}
        >
          {p.nextLabel}
        </button>
      </div>
    </div>
  );
}
