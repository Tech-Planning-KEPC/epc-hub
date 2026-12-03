// The editable part of the claim form (design.md 8.1 steps 2–6, 8.3.4 ③), shared by the new-claim and revision screens:
// 분류 card, receipt cards, [+ 영수증 추가], 청구인 card, and the bottom bar "영수증 N개 · $합계" + [확인 화면으로].
// [확인 화면으로] with missing fields shows the error summary at the top (each line links to its field) and moves the
// focus to the first field to fix (8.3.3 Field).
import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { LIMITS } from "@shared/constants";
import { formatCents } from "@shared/money";
import { call } from "../../../lib/api";
import { BottomBar, Button, Field, Notice, Section } from "../../../ui";
import type { PubCommittee } from "../lib/codes";
import {
  formProblemList,
  newKey,
  newReceipt,
  ownDupReady,
  ownDupSignature,
  receiptFieldId,
  totalCents,
  type FormProblem,
  type OwnCheckResult,
  type UiFile,
  type UiForm,
  type UiReceipt,
} from "../lib/formModel";
import { releaseSlot, uploadReceiptFile } from "../lib/upload";
import { PrepareError } from "../lib/images";
import { ApiError } from "../../../lib/api";
import { ReceiptCard, type ConflictKind } from "./ReceiptCard";
import { useReceiptOcr } from "../lib/useReceiptOcr";
import { releaseLock, runRefForSubmit, startLock } from "../lib/ocrState";
import { ClaimantSection } from "./ClaimantSection";
import { dropIndex, moveTo } from "../lib/reorder";
import { useT } from "../../../i18n";

interface Props {
  draftId: string;
  codes: PubCommittee[];
  form: UiForm;
  setForm: Dispatch<SetStateAction<UiForm>>;
  serverConflicts: Record<string, ConflictKind[]>;
  serverUnavailableItems?: Set<string>;
  email: string;
  onOpenFile: (f: UiFile) => void;
  /** Revision screen: existing files kept in the round changed (server budget, 6.6). */
  onKeptFilesChanged?: (keptFileIds: string[]) => void;
  onNext: () => void;
  nextLabel: string;
  /** 6.9.1 기능 표시: ocrAvailable from createDraft / startClaimRevision / getClaimForEdit (false or missing: off). */
  ocrAvailable?: boolean;
  /** The current 6.10 own-claim results per card (shown again on the review screen). */
  onOwnDupChange?: (m: Record<string, OwnCheckResult | null>) => void;
  /** Shown above the 분류 card (e.g. "지난 청구 정보로 채웠어요 [지우기]"). */
  top?: ReactNode;
  /** Shown after the 청구인 card, before the bottom bar (e.g. the 이 기기 설정 line). */
  beforeBar?: ReactNode;
}

const isImage = (t: string) => t.startsWith("image/");

/** Move the focus (and the view) to a field; fall back to its card. */
function focusField(target?: string, fallback?: string) {
  const el = (target && document.getElementById(target)) || (fallback && document.getElementById(fallback));
  if (!el) return;
  const focusable = el as HTMLElement;
  if ((focusable as HTMLInputElement).disabled) {
    const card = fallback ? document.getElementById(fallback) : null;
    card?.focus();
    card?.scrollIntoView({ block: "center" });
    return;
  }
  focusable.focus();
  focusable.scrollIntoView({ block: "center" });
}

export function ClaimForm(p: Props) {
  const { form, setForm } = p;
  const t = useT();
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
  const formRef = useRef(form);
  formRef.current = form;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  /** Attachments removed from the form; a late upload result for them is not applied (I8). */
  const removedKeys = useRef(new Set<string>());
  const addRef = useRef<HTMLButtonElement>(null);

  const updateReceipt = (rid: string, fn: (r: UiReceipt) => UiReceipt) =>
    setForm((f) => ({ ...f, receipts: f.receipts.map((r) => (r.receiptId === rid ? fn(r) : r)) }));
  const updateFile = (key: string, patch: Partial<UiFile>) =>
    setForm((f) => ({ ...f, receipts: f.receipts.map((r) => ({ ...r, files: r.files.map((x) => (x.key === key ? { ...x, ...patch } : x)) })) }));

  const keptIds = (f: UiForm) => f.receipts.flatMap((r) => r.files.filter((x) => x.kind === "existing").map((x) => x.fileId!));
  const isLive = (key: string) =>
    mounted.current && !removedKeys.current.has(key) && formRef.current.receipts.some((r) => r.files.some((x) => x.key === key));

  function addFiles(rid: string, files: File[]) {
    for (const file of files) {
      const key = newKey("f");
      // I1: a photo upload starts the card's input lock (date/merchant/amount, at most 20 s) when auto-read is on.
      const lock = !!p.ocrAvailable && isImage(file.type);
      updateReceipt(rid, (r) => {
        const next: UiReceipt = { ...r, files: [...r.files, { key, kind: "new", contentType: file.type, sizeBytes: file.size, status: "uploading" }] };
        return lock ? startLock(next, Date.now()) : next;
      });
      uploadReceiptFile(p.draftId, file)
        .then((u) => {
          // I8: removed while uploading → do not apply; give back the slot and the preview.
          if (!isLive(key)) {
            void releaseSlot(p.draftId, u.slotId);
            if (u.previewUrl) URL.revokeObjectURL(u.previewUrl);
            return;
          }
          updateFile(key, { status: "done", slotId: u.slotId, contentType: u.contentType, sizeBytes: u.sizeBytes, sha256: u.sha256, previewUrl: u.previewUrl, generation: u.generation });
        })
        .catch((e) => {
          if (!isLive(key)) return;
          const reason = e instanceof PrepareError ? e.reason : e instanceof ApiError ? e.reason : "upload_failed";
          // The reason code is kept; ReceiptCard shows its text in the current language.
          updateFile(key, { status: "error", error: reason });
          // The upload failed: nothing will be read for it. Keep the lock only for another photo still uploading.
          if (lock) {
            updateReceipt(rid, (r) =>
              r.files.some((x) => x.key !== key && x.status === "uploading" && isImage(x.contentType)) ? r : releaseLock(r),
            );
          }
        });
    }
  }

  function removeFile(rid: string, file: UiFile) {
    removedKeys.current.add(file.key);
    if (file.kind === "new" && file.slotId) void releaseSlot(p.draftId, file.slotId);
    if (file.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(file.previewUrl);
    setForm((f) => {
      const next = {
        ...f,
        receipts: f.receipts.map((r) => {
          if (r.receiptId !== rid) return r;
          const files = r.files.filter((x) => x.key !== file.key);
          // Deleting the card's last attachment clears the whole receipt block (asked first when it had values, I8).
          // Any other removal is a photo change: the input lock ends (I1).
          return files.length ? releaseLock({ ...r, files }) : { ...newReceipt(), receiptId: r.receiptId };
        }),
      };
      if (file.kind === "existing") p.onKeptFilesChanged?.(keptIds(next));
      return next;
    });
  }

  /** Focus after a card is removed: the card now at that place, else [+ 영수증 추가]. */
  const focusAfterRemove = (index: number) => () => {
    const cards = document.querySelectorAll<HTMLElement>("section.receipt-card");
    return cards[Math.min(index, cards.length - 1)] ?? addRef.current;
  };

  function removeReceipt(r: UiReceipt, index: number) {
    const latest = form.receipts.find((x) => x.receiptId === r.receiptId) ?? r;
    const all = [...r.files, ...latest.files];
    all.forEach((f) => removedKeys.current.add(f.key));
    all.forEach((f) => f.kind === "new" && f.slotId && void releaseSlot(p.draftId, f.slotId));
    // Free the removed photos' previews (card delete and [이 영수증 삭제]), like removeFile does.
    new Set(all.map((f) => f.previewUrl)).forEach((u) => u?.startsWith("blob:") && URL.revokeObjectURL(u));
    setForm((f) => {
      const rest = f.receipts.filter((x) => x.receiptId !== r.receiptId);
      // [삭제] on the only card clears it: an empty card to fill in (a claim needs at least one).
      const next = { ...f, receipts: rest.length ? rest : [newReceipt()] };
      if (r.files.some((x) => x.kind === "existing")) p.onKeptFilesChanged?.(keptIds(next));
      return next;
    });
    // The menu or notice button that was used is gone with the card.
    requestAnimationFrame(() => {
      const a = document.activeElement;
      if (!a || a === document.body || !a.isConnected) focusAfterRemove(index)()?.focus();
    });
  }

  // 카드 순서 = 출력물의 영수증 순서 (8.1). [⋯] 메뉴의 위로·아래로 옮기기와 끌어서 옮기기(컴퓨터)가 같은 함수를 쓴다.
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
  // The result applies to these values AND the auto-read run (1.17: a new run can change the ② auxiliary rule).
  const ownSig = (r: UiReceipt) => `${ownDupSignature(r)}|${runRefForSubmit(r) ?? ""}`;
  const ownInput = JSON.stringify(
    form.receipts.filter(ownDupReady).map((r) => ({
      cardId: r.receiptId,
      receiptDate: r.receiptDate,
      receiptAmount: r.receiptAmount.trim(),
      merchant: r.noMerchant ? null : r.merchant.trim(),
      noMerchant: r.noMerchant,
      // 1.17: the card's last auto-read run and its file refs (server uses them only for the ② auxiliary rule).
      runRef: runRefForSubmit(r),
      files: r.files.every((x) => (x.kind === "existing" ? !!x.fileId : !!x.slotId))
        ? r.files.map((x) => (x.kind === "existing" ? { fileId: x.fileId! } : { slotId: x.slotId! }))
        : undefined,
      sig: ownSig(r),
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
        departmentCode: form.departmentCode || null,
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
  }, [ownInput, ownOff, p.draftId, form.departmentCode]);
  const ownFor = (r: UiReceipt) => {
    const x = ownResults[r.receiptId];
    return x && x.sig === ownSig(r) && ownDupReady(r) ? x.res : null;
  };

  // Report the current own-claim notice per card (the review screen shows it next to the [계속 청구] reason).
  const ownReport = JSON.stringify(form.receipts.map((r) => [r.receiptId, ownFor(r)]));
  useEffect(() => {
    p.onOwnDupChange?.(Object.fromEntries(JSON.parse(ownReport) as [string, OwnCheckResult | null][]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownReport]);

  // 6.9 receipt auto-read: photos are read in the background and fill empty fields (nothing else on screen).
  useReceiptOcr({ draftId: p.draftId, available: !!p.ocrAvailable, form, setForm });

  const problems: FormProblem[] = formProblemList(form, undefined, t);
  if (unavailable.size) {
    const bad = form.receipts.flatMap((r) => r.allocations.map((a, i) => (unavailable.has(a.itemCode) ? receiptFieldId(r.receiptId, `alloc.${i}.item`) : null))).find(Boolean);
    problems.push({ text: t("c.itemUnavailable"), target: bad ?? undefined });
  }
  const total = totalCents(form);
  const conflictsFor = (rid: string) => [...new Set([...(p.serverConflicts[rid] ?? []), ...(draftConflicts[rid] ?? [])])];
  const claimantErrors = showErrors
    ? Object.fromEntries(problems.filter((x) => x.target?.startsWith("cl-")).map((x) => [x.target!, x.text]))
    : {};

  function next() {
    setShowErrors(true);
    if (!problems.length) return p.onNext();
    // Error summary on top + focus on the first field to fix (after the errors are drawn).
    const first = problems.find((x) => x.target) ?? problems[0];
    window.setTimeout(() => {
      if (first.target || first.fallback) focusField(first.target, first.fallback);
      else document.getElementById("claim-error-summary")?.scrollIntoView({ block: "start" });
    }, 0);
  }

  return (
    <div className="claim-form">
      {showErrors && problems.length > 0 && (
        <Notice tone="error" title={t("form.fixBelow")} id="claim-error-summary" className="error-summary" live>
          <ul>
            {problems.map((x) => (
              <li key={x.text + (x.target ?? "")}>
                {x.target || x.fallback ? (
                  <a
                    href={`#${x.target ?? x.fallback}`}
                    onClick={(e) => {
                      e.preventDefault();
                      focusField(x.target, x.fallback);
                    }}
                  >
                    {x.text}
                  </a>
                ) : (
                  x.text
                )}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      {p.top}

      <Section title={t("form.category")} aria-label={t("form.category")}>
        <Field label={t("form.committee")} required error={showErrors && !form.committeeCode ? t("prob.committee") : undefined}>
          <select id="cl-committee" value={form.committeeCode} onChange={(e) => setForm((f) => ({ ...f, committeeCode: e.target.value, departmentCode: "" }))}>
            <option value="">{t("form.committeePick")}</option>
            {p.codes.map((c) => (
              <option key={c.code} value={c.code}>{c.name}</option>
            ))}
          </select>
        </Field>
        <Field label={t("form.dept")} required error={showErrors && form.committeeCode && !form.departmentCode ? t("prob.dept") : undefined}>
          <select id="cl-dept" value={form.departmentCode} disabled={!committee} onChange={(e) => setForm((f) => ({ ...f, departmentCode: e.target.value }))}>
            <option value="">{committee ? t("form.deptPick") : t("form.deptFirst")}</option>
            {committee?.departments.map((d) => (
              <option key={d.code} value={d.code}>{d.name}</option>
            ))}
          </select>
        </Field>
      </Section>

      {form.receipts.map((r, i) => (
        <ReceiptCard
          key={r.receiptId}
          draftId={p.draftId}
          index={i}
          count={form.receipts.length}
          receipt={r}
          items={items}
          conflicts={conflictsFor(r.receiptId)}
          unavailableItems={unavailable}
          showErrors={showErrors}
          onChange={(nr) => updateReceipt(r.receiptId, () => nr)}
          onRemove={() => removeReceipt(r, i)}
          fallbackFocus={focusAfterRemove(i)}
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
          onDropReceipt={() => removeReceipt(r, i)}
          ocrHint={!!p.ocrAvailable}
        />
      ))}
      {form.receipts.length < LIMITS.receiptsPerClaim && (
        <button ref={addRef} type="button" className="add-receipt" onClick={() => setForm((f) => ({ ...f, receipts: [...f.receipts, newReceipt()] }))}>
          {t("form.addReceipt")}
        </button>
      )}

      <ClaimantSection form={form} onChange={(f) => setForm(f)} email={p.email} errors={claimantErrors} />

      {p.beforeBar}

      <BottomBar
        className="claim-total-bar"
        summary={
          <span className="claim-total">
            {t("form.receiptCount", { n: form.receipts.length })} · <strong>{formatCents(total)}</strong>
          </span>
        }
      >
        <Button variant="primary" onClick={next}>
          {p.nextLabel}
        </Button>
      </BottomBar>
    </div>
  );
}
