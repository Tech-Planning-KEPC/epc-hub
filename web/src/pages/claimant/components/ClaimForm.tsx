// The editable part of the claim form (design.md 8.1 steps 2–6, 8.3.4 ③), shared by the new-claim and revision screens:
// 분류 card, receipt cards, [+ 영수증 추가], 청구인 card, and the bottom bar "영수증 N개 · $합계" + [확인 화면으로].
// [확인 화면으로] with missing fields shows the error summary at the top (each line links to its field) and moves the
// focus to the first field to fix (8.3.3 Field).
import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { LIMITS } from "@shared/constants";
import { formatCents } from "@shared/money";
import { call } from "../lib/api";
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
  toServerForm,
  type FormProblem,
  type OwnCheckResult,
  type UiFile,
  type UiForm,
  type UiReceipt,
} from "../lib/formModel";
import { createSlot, getAttachmentState, outcomeUnknown, releaseSlot, uploadReceiptFile, type AttachmentState, type SlotRequest } from "../lib/upload";
import { reviewAttachmentsMatch } from "../lib/reviewSnapshot";
import { PrepareError } from "../lib/images";
import { ApiError } from "../lib/api";
import { ReceiptCard, type ConflictKind } from "./ReceiptCard";
import { useReceiptOcr } from "../lib/useReceiptOcr";
import { runRefForSubmit } from "../lib/ocrState";
import { ClaimantSection } from "./ClaimantSection";
import { dropIndex, moveTo } from "../lib/reorder";
import type { ClaimFocus } from "../lib/useClaimStageFocus";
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
  revision?: boolean;
  publicDevice?: boolean;
  editing: boolean;
  revealReceipts?: ClaimFocus[];
  onNext: (form: UiForm, ownDup: Record<string, OwnCheckResult | null>, state: AttachmentState) => void;
  nextLabel: string;
  /** 6.9.1 기능 표시: ocrAvailable from createDraft / startClaimRevision / getClaimForEdit (false or missing: off). */
  ocrAvailable?: boolean;
  /** Optional action above the classification card. */
  top?: ReactNode;
  /** Shown after the 청구인 card, before the bottom bar (e.g. the 이 기기 설정 line). */
  beforeBar?: ReactNode;
}

interface UploadAttempt {
  file: File;
  request?: SlotRequest;
  slotId?: string;
  mayHaveAllocated?: boolean;
  running: boolean;
  controller: AbortController;
}

const clearPreview = (url?: string) => {
  if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
};

/** Move the focus (and the view) to a field; fall back to its card. */
function focusField(target?: string, fallback?: string) {
  const el = (target && document.getElementById(target)) || (fallback && document.getElementById(fallback));
  if (!el) return;
  const focusable = el as HTMLElement;
  if (focusable.closest("[hidden], :disabled")) {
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

  const attempts = useRef(new Map<string, UploadAttempt>());
  const pendingRelease = useRef(new Map<string, UploadAttempt>());
  const previews = useRef(new Set<string>());
  useEffect(() => () => {
    for (const attempt of attempts.current.values()) attempt.controller.abort();
    for (const url of previews.current) clearPreview(url);
    previews.current.clear();
  }, []);
  const activeOps = useRef(0);
  const uploadsRunning = useRef(0);
  const uploadsWaiting = useRef<(() => void)[]>([]);
  const pendingKept = useRef<string[] | null>(null);
  const keptSave = useRef(Promise.resolve());
  const [attachmentWork, setAttachmentWork] = useState(0);
  const [attachmentError, setAttachmentError] = useState(false);
  const [versionMismatch, setVersionMismatch] = useState(false);
  const [checking, setChecking] = useState(false);
  const reviewCheckActive = useRef(false);

  function runAttachmentOp<T>(work: () => Promise<T>): Promise<T> {
    activeOps.current++;
    setAttachmentWork(activeOps.current);
    return work().finally(() => {
      activeOps.current--;
      if (mounted.current) setAttachmentWork(activeOps.current);
    });
  }

  const keptIds = (f: UiForm) => f.receipts.flatMap((r) =>
    r.files.flatMap((x) => x.kind === "existing" && x.fileId && !removedKeys.current.has(x.key) ? [x.fileId] : []),
  );
  const isLive = (key: string) => mounted.current && !removedKeys.current.has(key);
  const hasCleanupErrors = () => pendingKept.current !== null || pendingRelease.current.size > 0;

  async function cleanAttempt(key: string, attempt: UploadAttempt) {
    if (!attempt.slotId && !attempt.request) return;
    try {
      const id = attempt.slotId ?? (await createSlot(attempt.request!)).slotId;
      attempt.slotId = id;
      await releaseSlot(p.draftId, id);
      attempt.slotId = undefined;
      attempt.request = undefined;
      pendingRelease.current.delete(key);
    } catch {
      pendingRelease.current.set(key, attempt);
    } finally {
      if (mounted.current) setAttachmentError(hasCleanupErrors());
    }
  }

  function updateKept(ids: string[]) {
    pendingKept.current = ids;
    const run = keptSave.current.then(async () => {
      try {
        await call("updateRevisionFiles", { draftId: p.draftId, keptFileIds: ids });
        if (pendingKept.current === ids) pendingKept.current = null;
      } catch {
        // A newer edit already queued a more complete set. Only the latest failed set is retried.
      } finally {
        if (mounted.current) setAttachmentError(hasCleanupErrors());
      }
    });
    keptSave.current = run;
    void runAttachmentOp(() => run);
  }

  function retryCleanup() {
    const kept = pendingKept.current;
    if (kept) updateKept(kept);
    for (const [key, attempt] of pendingRelease.current) {
      void runAttachmentOp(() => cleanAttempt(key, attempt));
    }
  }

  function beginUpload(key: string, file: File) {
    const attempt: UploadAttempt = { file, running: true, controller: new AbortController() };
    attempts.current.set(key, attempt);
    void runAttachmentOp(async () => {
      if (uploadsRunning.current >= 2) {
        await new Promise<void>((resolve) => uploadsWaiting.current.push(resolve));
      } else {
        uploadsRunning.current++;
      }
      try {
        if (attempt.controller.signal.aborted) return;
        const u = await uploadReceiptFile(p.draftId, file, {
          signal: attempt.controller.signal,
          preparing: (request) => { attempt.request = request; },
          allocationUnknown: () => { attempt.mayHaveAllocated = true; },
          allocated: (slotId) => { attempt.slotId = slotId; },
          progress: (progress) => { if (isLive(key)) updateFile(key, { progress }); },
        });
        if (!isLive(key)) return await cleanAttempt(key, attempt);
        updateFile(key, { status: "done", slotId: u.slotId, contentType: u.contentType, sizeBytes: u.sizeBytes, sha256: u.sha256, generation: u.generation, progress: undefined });
      } catch (e) {
        // A known refusal has not allocated a slot. A lost response may have, even when no ID reached this tab.
        if (attempt.slotId || (attempt.request && (attempt.mayHaveAllocated || outcomeUnknown(e)))) await cleanAttempt(key, attempt);
        else attempt.request = undefined;
        if (!isLive(key)) return;
        const reason = e instanceof PrepareError ? e.reason : e instanceof ApiError ? e.reason : "upload_failed";
        updateFile(key, { status: "error", error: reason, progress: undefined });
      } finally {
        attempt.running = false;
        const next = uploadsWaiting.current.shift();
        if (next) next();
        else uploadsRunning.current--;
      }
    });
  }

  function addFiles(rid: string, files: File[]) {
    for (const file of files) {
      const key = newKey("f");
      const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
      if (previewUrl) previews.current.add(previewUrl);
      updateReceipt(rid, (r) => ({
        ...r,
        attachmentGeneration: (r.attachmentGeneration ?? 0) + 1,
        files: [...r.files, { key, kind: "new", contentType: file.type, sizeBytes: file.size, filename: file.name, status: "uploading", previewUrl, progress: 0 }],
      }));
      beginUpload(key, file);
    }
  }

  function retryUpload(file: UiFile) {
    const attempt = attempts.current.get(file.key);
    if (!attempt || pendingRelease.current.has(file.key) || !p.editing) return;
    updateFile(file.key, { status: "uploading", error: undefined, progress: 0 });
    beginUpload(file.key, attempt.file);
  }

  function removeAttachments(files: UiFile[]) {
    for (const f of files) {
      if (removedKeys.current.has(f.key)) continue;
      removedKeys.current.add(f.key);
      const attempt = attempts.current.get(f.key);
      if (attempt?.running) attempt.controller.abort();
      else if (attempt?.slotId && !pendingRelease.current.has(f.key)) {
        void runAttachmentOp(() => cleanAttempt(f.key, attempt));
      }
      clearPreview(f.previewUrl);
      if (f.previewUrl) previews.current.delete(f.previewUrl);
      attempts.current.delete(f.key);
    }
    if (p.revision && files.some((f) => f.kind === "existing")) updateKept(keptIds(formRef.current));
  }

  function removeFile(rid: string, file: UiFile) {
    removeAttachments([file]);
    updateReceipt(rid, (r) => {
      const files = r.files.filter((x) => x.key !== file.key);
      const attachmentGeneration = (r.attachmentGeneration ?? 0) + 1;
      return files.length ? { ...r, files, attachmentGeneration } : { ...newReceipt(), receiptId: r.receiptId, attachmentGeneration };
    });
  }

  /** Focus after a card is removed: the card now at that place, else [+ 영수증 추가]. */
  const focusAfterRemove = (index: number) => () => {
    const cards = document.querySelectorAll<HTMLElement>("section.receipt-card");
    return cards[Math.min(index, cards.length - 1)] ?? addRef.current;
  };

  function removeReceipt(r: UiReceipt, index: number) {
    const latest = formRef.current.receipts.find((x) => x.receiptId === r.receiptId) ?? r;
    removeAttachments(latest.files);
    setForm((f) => {
      const rest = f.receipts.filter((x) => x.receiptId !== r.receiptId);
      return { ...f, receipts: rest.length ? rest : [newReceipt()] };
    });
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
  const [checkedDupInput, setCheckedDupInput] = useState("");
  useEffect(() => {
    let active = true;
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
          if (active) setDraftConflicts(m);
        })
        .catch(() => undefined)
        .finally(() => { if (active) setCheckedDupInput(dupInput); });
    }, 800);
    return () => { active = false; clearTimeout(t); };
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
    const x = ownRef.current[r.receiptId];
    return x && x.sig === ownSig(r) && ownDupReady(r) ? x.res : null;
  };

  // 6.9 receipt auto-read: photos are read in the background and fill empty fields (nothing else on screen).
  useReceiptOcr({
    draftId: p.draftId,
    available: !!p.ocrAvailable,
    editing: p.editing,
    form,
    setForm,
  });

  const problems: FormProblem[] = formProblemList(form, undefined, t);
  if (unavailable.size) {
    const bad = form.receipts.flatMap((r) => r.allocations.map((a, i) => (unavailable.has(a.itemCode) ? receiptFieldId(r.receiptId, `alloc.${i}.item`) : null))).find(Boolean);
    problems.push({ text: t("c.itemUnavailable"), target: bad ?? undefined });
  }
  const total = totalCents(form);
  const [attachedOnce, setAttachedOnce] = useState(false);
  const hasFiles = form.receipts.some((r) => r.files.length > 0);
  useEffect(() => { if (hasFiles) setAttachedOnce(true); }, [hasFiles]);
  const conflictsFor = (rid: string) => [...new Set([...(p.serverConflicts[rid] ?? []), ...(draftConflicts[rid] ?? [])])];
  const claimantErrors = showErrors
    ? Object.fromEntries(problems.filter((x) => x.target?.startsWith("cl-")).map((x) => [x.target!, x.text]))
    : {};

  async function next() {
    setShowErrors(true);
    setVersionMismatch(false);
    if (!problems.length) {
      if (activeOps.current || hasCleanupErrors() || reviewCheckActive.current) return;
      reviewCheckActive.current = true;
      setChecking(true);
      const startForm = formRef.current;
      try {
        const attachmentState = await getAttachmentState(p.draftId);
        if (!mounted.current || activeOps.current || hasCleanupErrors()) return;
        const current = formRef.current;
        if (!reviewAttachmentsMatch(current, attachmentState)) return setVersionMismatch(true);
        // A change visible in the form while the server is checking attachments needs a fresh review click.
        if (current !== startForm && JSON.stringify(toServerForm(current)) !== JSON.stringify(toServerForm(startForm))) return;
        const ownDup = Object.fromEntries(current.receipts.map((r) => [r.receiptId, ownFor(r)]));
        p.onNext(current, ownDup, attachmentState);
      } catch {
        if (mounted.current) setVersionMismatch(true);
      } finally {
        reviewCheckActive.current = false;
        if (mounted.current) setChecking(false);
      }
      return;
    }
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
      {versionMismatch && <Notice tone="warn" live>{t("form.attachmentMismatch")}</Notice>}
      {attachmentError && (
        <Notice tone="warn" live action={<Button variant="text" onClick={retryCleanup} disabled={attachmentWork > 0}>{t("c.retry")}</Button>}>
          {t("form.attachmentReleasePending")}
        </Notice>
      )}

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

      <div className="claim-receipts-heading">
        <h2>{t("form.receiptsHeading")}</h2>
        {!p.revision && (hasFiles || attachedOnce) && (
          <p>{t(p.publicDevice ? "form.publicDraft" : "form.localDraft")}</p>
        )}
      </div>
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
          revealRequest={p.revealReceipts?.find((target) => target.receiptId === r.receiptId)}
          checking={checking || attachmentWork > 0 || attachmentError ||
            (form.receipts.length > 1 && checkedDupInput !== dupInput) ||
            (!ownOff && ownDupReady(r) && !ownFor(r))}
          onChange={(update) => updateReceipt(r.receiptId, update)}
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
          onRetryFile={retryUpload}
          revision={p.revision}
          publicDevice={p.publicDevice}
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

      <ClaimantSection form={form} onChange={({ claimant, payee, payeeOn }) => setForm((f) => ({ ...f, claimant, payee, payeeOn }))} email={p.email} errors={claimantErrors} />

      {p.beforeBar}

      <BottomBar
        className="claim-total-bar"
        summary={
          <>
            <div className="claim-total">
              <span>{t("form.receiptCount", { n: form.receipts.length })}</span>
              <strong>{formatCents(total)}</strong>
            </div>
            <div className="claim-total-status" role="status">
              {checking ? t("form.attachmentsChecking") : attachmentWork > 0 ? t("form.attachmentsWorking") : null}
            </div>
          </>
        }
      >
        <Button variant="primary" onClick={() => void next()} disabled={attachmentWork > 0 || checking || attachmentError}>
          {p.nextLabel}
        </Button>
      </BottomBar>
    </div>
  );
}
