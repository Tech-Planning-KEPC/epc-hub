// One receipt card (design.md 8.1 step 3, 8.3.4 ③ and 8.3.4-1 ③ 영수증 카드).
//   - Title "영수증 N" + [⋯] menu ("영수증 N 옵션": 위로·아래로 옮기기, 이 영수증 삭제 — with a confirm sheet when the card
//     has content; the only card is left as an empty card). Desktop also keeps the drag handle for reordering.
//   - Warnings on top: duplicate conflicts (6.8), the own-claim notice with [이 영수증 삭제] / [계속 청구] (6.10).
//   - Photo strip: 72×96 thumbnails (✕ = "사진 삭제") and two dashed tiles [영수증 스캔] / [사진첩/파일에서 고르기]; above
//     them one line "AI로 날짜·상호·금액을 추출합니다." + [자세히] (privacy details sheet, 10.4). Every photo goes
//     through the scanner one by one; PDFs are uploaded as they are. Thumbnails show the greyscale preview (6.11).
//   - While the photos are read: "영수증을 읽는 중…" while date, merchant and amount remain editable.
//   - Deleting the last photo/PDF of a card with values asks first (I8), since the card values are cleared with it.
//   - 일부만 청구 under the amount, 항목 나누기 under the item: small text buttons; [전액 청구로 되돌리기] / [나누기 취소]
//     appear in the same place.
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { LIMITS } from "@shared/constants";
import { formatCents, parseDollarsToCents } from "@shared/money";
import { addDays, pacificDate } from "@shared/time";
import { Button, Field, Icon, Menu, Notice, Section, Sheet, Spinner } from "../../../ui";
import type { PubItem } from "../lib/codes";
import { CARD_DRAG_TYPE } from "../lib/reorder";
import {
  autoAllocation,
  claimedCents,
  newKey,
  ownDupNotice,
  receiptCardDomId,
  receiptProblems,
  withOwnDupReset,
  type OwnCheckResult,
  type UiFile,
  type UiReceipt,
} from "../lib/formModel";
import { grayPreviewPixels, releaseCanvas } from "../lib/images";
import { isOcrBusy, markManual } from "../lib/ocrState";
import { warmOcr } from "../lib/ocrWarm";
import { ScannerEntry } from "./ScannerEntry";
import { finishTiming, startTiming } from "../../../lib/performance";
import type { ClaimFocus } from "../lib/useClaimStageFocus";
import { useT, type MsgKey } from "../../../i18n";
import { reasonText } from "../../../i18n/errors";

export { receiptCardDomId };

/** "same_receipt" is a display marker (1.17 ② 보조 판정 "매우 높음"), always together with a same_info kind. */
export type ConflictKind = "same_file" | "same_file_in_claim" | "same_info" | "same_info_in_claim" | "same_receipt";

const CONFLICT_KEY: Record<ConflictKind, MsgKey> = {
  same_receipt: "conf.same_receipt",
  same_file: "conf.same_file",
  same_file_in_claim: "conf.same_file_in_claim",
  same_info: "conf.same_info",
  same_info_in_claim: "conf.same_info_in_claim",
};

interface Props {
  index: number;
  count: number;
  receipt: UiReceipt;
  items: PubItem[];
  conflicts: ConflictKind[];
  unavailableItems: Set<string>;
  showErrors: boolean;
  checking: boolean;
  revealRequest?: ClaimFocus;
  onChange: (update: (r: UiReceipt) => UiReceipt) => void;
  /** Drop the card (the only card is replaced by an empty one). Called after the confirm sheet when needed. */
  onRemove: () => void;
  onMove: (dir: -1 | 1) => void;
  /** Focus target after this card is removed (next card or [+ 영수증 추가]). */
  fallbackFocus?: () => HTMLElement | null | undefined;
  /** This card is the one being dragged. */
  dragging?: boolean;
  /** Where the dragged card would land relative to this card. */
  dropMark?: "before" | "after" | null;
  onCardDragStart?: () => void;
  onCardDragOver?: (after: boolean) => void;
  onCardDrop?: (after: boolean) => void;
  onCardDragEnd?: () => void;
  onRetryFile?: (f: UiFile) => void;
  revision?: boolean;
  publicDevice?: boolean;
  onAddFiles: (files: File[]) => void;
  /** Remove one attachment (the confirm for the last one is done here). */
  onRemoveFile: (f: UiFile) => void;
  onOpenFile: (f: UiFile) => void;
  /** 6.10 own-claim check result for the card's CURRENT date/amount/merchant (null: none or stale). */
  ownDup?: OwnCheckResult | null;
  /** [이 영수증 삭제] in the own-claim notice: drop this card. */
  onDropReceipt?: () => void;
  /** 6.9.1: auto-read is on (ocrAvailable): the one-line notice and reading indicator. */
  ocrHint?: boolean;
  /** Draft id, for the auto-read warm-up ping when a scan or pick starts (6.9.3 깨우기). */
  draftId?: string;
}

interface ScanJob {
  id: number;
  file: File;
  source: "camera" | "file";
  receivedAt: number;
}
let scanSeq = 0;

const isCardDrag = (e: DragEvent) => Array.from(e.dataTransfer.types).includes(CARD_DRAG_TYPE);
/** Lower half of the card → drop after it, upper half → before it. */
const isAfter = (e: DragEvent<HTMLElement>) => {
  const box = e.currentTarget.getBoundingClientRect();
  return e.clientY > box.top + box.height / 2;
};

/** Values typed (or read) in this receipt block, files aside. */
function hasValues(r: UiReceipt): boolean {
  return (
    !!r.receiptDate ||
    !!r.merchant ||
    r.noMerchant ||
    !!r.receiptAmount ||
    r.partial ||
    !!r.partialReason ||
    r.exceptionReason !== null ||
    !!r.duplicateAck ||
    r.allocations.some((a) => !!a.itemCode || !!a.description || !!a.amount)
  );
}
/** Anything typed or attached in this receipt block (card delete asks first only then). */
const hasContent = (r: UiReceipt) => r.files.length > 0 || hasValues(r);

export function ReceiptCard(p: Props) {
  const t = useT();
  const r = p.receipt;
  const rid = r.receiptId;
  const n = p.index + 1;
  // Changing date, amount or merchant clears [계속 청구] (6.10 처리 흐름 6); the old check result goes stale too.
  // Fields the user changes are never overwritten by auto-read again (6.9.1).
  const set = (patch: Partial<UiReceipt>) => p.onChange((current) => markManual(current, withOwnDupReset(current, patch)));
  const own = p.ownDup ? ownDupNotice(p.ownDup, t) : null;
  const ownKind = p.ownDup?.matches.some((m) => m.strength === "strong") ? "own_strong" : "own_weak";
  const albumRef = useRef<HTMLInputElement>(null);
  const scanRef = useRef<HTMLInputElement>(null);
  const attachmentArea = useRef<HTMLDivElement>(null);
  const cameraStarted = useRef<number | null>(null);
  // Photos waiting for the scanner, one at a time ("camera": [영수증 스캔], "file": picked or dropped).
  const [queue, setQueue] = useState<ScanJob[]>([]);
  const [over, setOver] = useState(false);
  const [askDelete, setAskDelete] = useState(false);
  const [askFile, setAskFile] = useState<UiFile | null>(null);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const today = pacificDate(new Date());
  const problems = receiptProblems(r, today, t);
  const errorOf = (field: string) => p.showErrors ? problems.find((x) => x.field === field)?.text : undefined;
  // The OCR status is informational. Users can edit the fields throughout reading.
  const busy = isOcrBusy(r, !!p.ocrHint);
  const readIncomplete = !!p.ocrHint && !!r.ocr && !busy &&
    ["slow", "error", "partial", "unreadable", "expired", "failed", "discarded", "stale", "disabled", "limited"].includes(r.ocr.phase) &&
    (!r.receiptDate || !r.receiptAmount || (!r.noMerchant && !r.merchant));
  const receiptCents = parseDollarsToCents(r.receiptAmount);
  const claimed = claimedCents(r);
  const isPartial = receiptCents !== null && claimed > 0 && claimed < receiptCents;
  const old = r.receiptDate && r.receiptDate < addDays(today, -365);
  const room = LIMITS.filesPerReceipt - r.files.length;
  // One card = one receipt (design Q55): once a photo or PDF is on the card the scan/pick tiles go away; more pages of
  // the same receipt come from the scanner's [다음 장 추가], another receipt from [+ 영수증 추가].
  const canAddFile = r.files.length === 0 && queue.length === 0;
  const infoConflict = p.conflicts.includes("same_info") || p.conflicts.includes("same_info_in_claim");
  const id = (s: string) => `${rid}-${s}`;
  const body = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const canCollapse = !problems.length && !queue.length && !busy && !p.checking &&
    !p.conflicts.length && !p.revealRequest?.invalid && !own && !r.ocrAckReset && !askDelete && !askFile && !privacyOpen &&
    !r.allocations.some((a) => p.unavailableItems.has(a.itemCode));
  useLayoutEffect(() => {
    if (!canCollapse || p.revealRequest) setCollapsed(false);
  }, [canCollapse, p.revealRequest]);
  const hidden = collapsed && canCollapse;
  const attachmentStatus = queue.length ? t("rc.processing") :
    r.files.some((f) => f.status === "error") ? t("rc.error") :
    r.files.some((f) => f.status === "uploading") ? t("rc.uploading") :
    r.files.length ? t("rv.files", { n: r.files.length }) : t("rc.noAttachments");

  function toggleBody() {
    if (!hidden && body.current?.contains(document.activeElement)) toggle.current?.focus();
    setCollapsed(!hidden);
  }


  useEffect(() => {
    const area = attachmentArea.current;
    if (!area) return;
    let cancelIdle: (() => void) | undefined;
    const schedule = () => {
      if (cancelIdle) return;
      // The warm import never supplies a cached fallback component to the actual scanner entry.
      const preload = () => { void import("./Scanner").catch(() => undefined); };
      if ("requestIdleCallback" in window) {
        const handle = window.requestIdleCallback(preload);
        cancelIdle = () => window.cancelIdleCallback(handle);
      } else {
        const handle = globalThis.setTimeout(preload, 500);
        cancelIdle = () => globalThis.clearTimeout(handle);
      }
    };
    const observer = typeof IntersectionObserver !== "undefined" ? new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        schedule();
        observer?.disconnect();
      }
    }) : null;
    if (observer) observer.observe(area);
    else schedule();
    return () => { observer?.disconnect(); cancelIdle?.(); };
  }, []);

  /** Picked or dropped files: PDFs (and other non-images) upload as they are; photos go to the scanner one by one. */
  const pick = (list: FileList | null) => {
    if (!list?.length) return;
    warmOcr(p.draftId, !!p.ocrHint);
    const files = [...list].slice(0, Math.max(0, room - queue.length));
    const direct = files.filter((f) => !f.type.startsWith("image/"));
    const photos = files.filter((f) => f.type.startsWith("image/"));
    if (direct.length) p.onAddFiles(direct);
    if (photos.length) setQueue((q) => [...q, ...photos.map((file) => ({ id: ++scanSeq, file, source: "file" as const, receivedAt: startTiming() }))]);
  };
  const onDrop = (e: DragEvent) => {
    if (isCardDrag(e)) return; // a card dropped on the file zone: let the card handler below reorder
    e.preventDefault();
    setOver(false);
    pick(e.dataTransfer.files);
  };
  const job = queue[0];
  const nextJob = () => setQueue((q) => q.slice(1));

  const setAlloc = (i: number, patch: Partial<UiReceipt["allocations"][number]>) =>
    set({ allocations: r.allocations.map((a, j) => (j === i ? { ...a, ...patch } : a)) });

  /** ✕ on a thumbnail: the last attachment of a card with values clears the card too → ask first (I8). */
  const removeFile = (f: UiFile) => {
    if (r.files.length === 1 && hasValues(r)) setAskFile(f);
    else p.onRemoveFile(f);
  };
  const removeCard = () => {
    if (hasContent(r)) setAskDelete(true);
    else p.onRemove();
  };

  const fileErrors = r.files.map((f, i) => (f.status === "error" ? { key: f.key, text: t("rc.fileErr", { n: i + 1, text: f.error ? reasonText(t, f.error) : t("rc.uploadFailed") }) } : null)).filter(Boolean) as {
    key: string;
    text: string;
  }[];

  const dragHandle =
    p.count > 1 ? (
      <span
        className="drag-handle hide-phone"
        draggable
        title={t("rc.drag")}
        aria-hidden="true"
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData(CARD_DRAG_TYPE, rid);
          const el = document.getElementById(receiptCardDomId(rid));
          if (el) e.dataTransfer.setDragImage(el, 24, 24);
          p.onCardDragStart?.();
        }}
        onDragEnd={() => p.onCardDragEnd?.()}
      >
        ⠿
      </span>
    ) : null;

  const showSplitLines = !autoAllocation(r) && (r.split || r.allocations.length > 1);

  return (
    <Section
      id={receiptCardDomId(rid)}
      tabIndex={-1}
      className={`receipt-card${p.conflicts.length ? " has-conflict" : ""}${p.dragging ? " dragging" : ""}${p.dropMark ? ` drop-${p.dropMark}` : ""}`}
      aria-label={t("rc.title", { n })}
      title={t("rc.title", { n })}
      action={
        <div className="receipt-card-actions">
          {dragHandle}
          <Menu
            label={t("rc.options", { n })}
            items={[
              { label: t("rc.up"), onSelect: () => p.onMove(-1), disabled: p.index === 0, key: "up" },
              { label: t("rc.down"), onSelect: () => p.onMove(1), disabled: p.index === p.count - 1, key: "down" },
              { separator: true, key: "sep" },
              { label: t("rc.delete"), onSelect: removeCard, danger: true, key: "delete" },
            ]}
          />
        </div>
      }
      onDragOver={(e) => {
        if (!isCardDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        p.onCardDragOver?.(isAfter(e));
      }}
      onDrop={(e) => {
        if (!isCardDrag(e)) return;
        e.preventDefault();
        p.onCardDrop?.(isAfter(e));
      }}
    >
      <div className="receipt-overview">
        <div className="receipt-overview-text">
          {(r.noMerchant || r.merchant.trim()) && <strong>{r.noMerchant ? t("c.noMerchantTag") : r.merchant}</strong>}
          {claimed > 0 && <strong className="receipt-overview-amount">{formatCents(claimed)}</strong>}
          <span className="receipt-overview-attachments">{attachmentStatus}</span>
        </div>
        {canCollapse && (
          <Button ref={toggle} variant="text" className="receipt-disclosure"
            aria-controls={id("content")} aria-expanded={!hidden}
            aria-label={t(hidden ? "rc.expandNamed" : "rc.collapseNamed", { n })} onClick={toggleBody}>
            {t(hidden ? "rc.expand" : "rc.collapse")}
          </Button>
        )}
      </div>
      <div ref={body} id={id("content")} hidden={hidden}>
      {p.conflicts.map((k) => (
        <Notice key={k} tone="error" className="conflict-text">
          {t(CONFLICT_KEY[k])}
        </Notice>
      ))}
      {r.ocrAckReset && <Notice tone="info" live>{t("form.ownAckReset")}</Notice>}
      {own && (
        <Notice tone={own.ask ? "warn" : "info"} className={own.ask ? "own-dup-notice ask" : "own-dup-notice"} live>
          {own.lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
          {own.ask && !r.duplicateAck && (
            <div className="row notice-actions">
              <Button onClick={() => p.onDropReceipt?.()}>{t("rc.delete")}</Button>
              <Button onClick={() => set({ duplicateAck: { kind: ownKind, reason: "" }, ocrAckReset: false })}>{t("rc.keep")}</Button>
            </div>
          )}
        </Notice>
      )}
      {r.duplicateAck && (
        <div className="reason-block">
          <Field label={t("rc.dupAckLabel")} error={errorOf("duplicateAck")}>
            <textarea
              id={id("dupack")}
              rows={2}
              maxLength={LIMITS.reasonMaxLen}
              value={r.duplicateAck.reason}
              onChange={(e) => set({ duplicateAck: { ...r.duplicateAck!, reason: e.target.value } })}
              placeholder={t("rc.dupAckPh")}
            />
          </Field>
          <Button variant="text" className="small-text" onClick={() => set({ duplicateAck: null })}>{t("rc.dupAckCancel")}</Button>
        </div>
      )}
      {infoConflict && r.exceptionReason === null && !r.duplicateAck?.reason.trim() && (
        <Button onClick={() => set({ exceptionReason: "" })}>{t("rc.different")}</Button>
      )}
      {r.exceptionReason !== null && (
        <div className="reason-block">
          <Field label={t("rc.exceptionLabel")} error={errorOf("exceptionReason")}>
            <textarea
              id={id("exception")}
              rows={2}
              maxLength={LIMITS.reasonMaxLen}
              value={r.exceptionReason}
              onChange={(e) => set({ exceptionReason: e.target.value })}
              placeholder={t("rc.exceptionPh")}
            />
          </Field>
          <Button variant="text" className="small-text" onClick={() => set({ exceptionReason: null })}>{t("rc.exceptionCancel")}</Button>
        </div>
      )}

      {p.ocrHint && canAddFile && (
        <p className="ocr-note">
          {t("rc.ai")}{" "}
          <Button variant="text" className="small-text inline" onClick={() => setPrivacyOpen(true)}>{t("rc.details")}</Button>
        </p>
      )}
      <div
        id={id("files")}
        tabIndex={-1}
        ref={attachmentArea}
        className={`photo-strip receipt-files${over ? " over" : ""}`}
        onDragOver={(e) => {
          if (isCardDrag(e) || !canAddFile) return;
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => (canAddFile ? onDrop(e) : undefined)}
      >
        {r.files.map((f, i) => {
          const photo = f.kind === "new" && f.previewUrl && f.contentType.startsWith("image/");
          return (
            <div key={f.key} className="file-thumb" data-upload-status={f.status}>
              <button type="button" className="thumb-open" onClick={() => p.onOpenFile(f)} disabled={f.status !== "done" && !f.previewUrl} aria-label={t("rc.viewFile", { n: i + 1 })}>
                {photo ? (
                  <GrayPreview src={f.previewUrl!} maxSide={192} label={t("rc.grayPreview")} />
                ) : (
                  <span className="thumb-kind">
                    <Icon name="file" />
                    {f.contentType === "application/pdf" ? <span title={f.filename} style={{ overflow: "hidden", maxWidth: "100%", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.filename ?? "PDF"}</span> : t("rc.photo")}
                  </span>
                )}
              </button>
              {f.status === "uploading" && <span className="thumb-status">{f.progress ? t("rc.uploadProgress", { percent: f.progress }) : t("rc.uploading")}</span>}
              {f.status === "error" && (
                <span className="thumb-status error">
                  {p.onRetryFile ? <Button variant="text" className="small-text" onClick={() => p.onRetryFile?.(f)}>{t("rc.retryUpload")}</Button> : t("rc.error")}
                </span>
              )}
              <button type="button" className="thumb-remove" aria-label={t("rc.removePhoto")} onClick={() => removeFile(f)}>
                <Icon name="x" />
              </button>
            </div>
          );
        })}
        {canAddFile && (
          <>
            <input ref={albumRef} type="file" accept="image/*,application/pdf" multiple hidden onChange={(e) => (pick(e.target.files), (e.target.value = ""))} />
            {/* [영수증 스캔] phase 1: take one photo with the camera, then the scanner crops it. */}
            <input
              ref={scanRef}
              type="file"
              accept="image/*"
              capture="environment"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (cameraStarted.current !== null) finishTiming("camera-picker", cameraStarted.current);
                cameraStarted.current = null;
                if (f) setQueue((q) => [...q, { id: ++scanSeq, file: f, source: "camera", receivedAt: startTiming() }]);
              }}
            />
            <button
              type="button"
              className="photo-tile"
              aria-label={t("rc.scan")}
              onClick={() => {
                warmOcr(p.draftId, !!p.ocrHint);
                cameraStarted.current = startTiming();
                scanRef.current?.click();
              }}
            >
              <Icon name="camera" />
              <span>{t("rc.scanL1")}<br />{t("rc.scanL2")}</span>
            </button>
            <button
              type="button"
              className="photo-tile"
              aria-label={t("rc.pick")}
              onClick={() => {
                warmOcr(p.draftId, !!p.ocrHint);
                albumRef.current?.click();
              }}
            >
              <Icon name="image" />
              <span>{t("rc.pickL1")}<br />{t("rc.pickL2")}</span>
            </button>
          </>
        )}
      </div>
      {fileErrors.map((x) => (
        <p key={x.key} className="ui-field-error file-error">
          <Icon name="info" />
          <span>{x.text}</span>
        </p>
      ))}
      {errorOf("files") && (
        <p className="ui-field-error file-error" aria-live="polite">
          <Icon name="info" />
          <span>{errorOf("files")}</span>
        </p>
      )}
      {busy && (
        <p className="ocr-busy" role="status">
          <Spinner /> {t("rc.reading")}
        </p>
      )}

      {readIncomplete && (
        <p className="muted" role="status">{t(r.ocr?.phase === "slow" ? "rc.readDelayed" : "rc.readIncomplete")}</p>
      )}

      <div className="receipt-fields" data-reading={busy || undefined}>
        <div className="date-amount">
          <Field label={t("rc.date")} error={errorOf("receiptDate")} hint={old ? t("rc.oldHint") : undefined} required>
            <input id={id("date")} data-ocr-receipt={rid} type="date" max={today} value={r.receiptDate} onChange={(e) => set({ receiptDate: e.target.value })} />
          </Field>
          <div className="amount-block">
            <Field label={t("rc.amount")} error={errorOf("receiptAmount")} required>
              <input id={id("amount")} data-ocr-receipt={rid} inputMode="decimal" placeholder="0.00" value={r.receiptAmount} onChange={(e) => set({ receiptAmount: e.target.value })} />
            </Field>
            {!r.partial ? (
              <Button
                variant="text"
                className="small-text under-field"
                onClick={() => set({ partial: true, allocations: r.allocations.map((x) => ({ ...x, amount: x.amount || r.receiptAmount })) })}
              >
                {t("rc.partial")}
              </Button>
            ) : (
              <div className="inline-extra">
                {!showSplitLines && (
                  <Field label={t("rc.claimAmount")} error={errorOf("allocations")} required>
                    <input id={id("amount-0")} inputMode="decimal" placeholder="0.00" value={r.allocations[0]?.amount ?? ""} onChange={(e) => setAlloc(0, { amount: e.target.value })} />
                  </Field>
                )}
                <Button variant="text" className="small-text under-field" onClick={() => set({ partial: false, partialReason: "" })}>
                  {t("rc.full")}
                </Button>
              </div>
            )}
          </div>
        </div>
        {isPartial && (
          <Field label={t("rc.partialReason")} error={errorOf("partialReason")} required>
            <input id={id("partial-reason")} maxLength={LIMITS.reasonMaxLen} value={r.partialReason} placeholder={t("rc.partialPh")} onChange={(e) => set({ partialReason: e.target.value })} />
          </Field>
        )}
        <div className="merchant-block">
          <Field label={t("rc.merchant")} error={errorOf("merchant")} required={!r.noMerchant}>
            <input
              id={id("merchant")}
              data-ocr-receipt={rid}
              value={r.noMerchant ? "" : r.merchant}
              disabled={r.noMerchant}
              maxLength={LIMITS.merchantMaxLen}
              placeholder={t("rc.merchantPh")}
              onChange={(e) => set({ merchant: e.target.value })}
            />
          </Field>
          <label className="row no-merchant">
            <input type="checkbox" checked={r.noMerchant} onChange={(e) => set({ noMerchant: e.target.checked })} />
            {t("rc.noMerchant")}
          </label>
        </div>

        <hr className="ui-divider" />

        {r.allocations.map((a, i) => {
          const bad = p.unavailableItems.has(a.itemCode);
          const many = r.allocations.length > 1;
          return (
            <div key={a.key} className={`alloc${bad ? " alloc-bad" : ""}${many ? " alloc-line" : ""}`}>
              <Field
                label={many ? t("rc.itemN", { n: i + 1 }) : t("rc.item")}
                error={bad ? t("rc.itemBad") : errorOf(`alloc.${i}.item`)}
                required
              >
                <select id={id(`item-${i}`)} value={a.itemCode} disabled={p.items.length === 0} onChange={(e) => setAlloc(i, { itemCode: e.target.value })}>
                  <option value="">{p.items.length === 0 ? t("rc.itemDeptFirst") : t("rc.itemPick")}</option>
                  {bad && <option value={a.itemCode}>{t("rc.itemUnavail", { code: a.itemCode })}</option>}
                  {p.items.map((it) => (
                    <option key={it.code} value={it.code}>{it.code} {it.name}</option>
                  ))}
                </select>
              </Field>
              <Field label={t("rc.desc")} error={errorOf(`alloc.${i}.desc`)} required>
                <input id={id(`desc-${i}`)} maxLength={LIMITS.descriptionMaxLen} value={a.description} placeholder={t("rc.descPh")} onChange={(e) => setAlloc(i, { description: e.target.value })} />
              </Field>
              {showSplitLines && (
                <div className="alloc-amount-row">
                  <Field label={t("rc.splitAmount")} required error={i === 0 ? errorOf("allocations") : undefined} className="grow">
                    <input id={id(`amount-${i}`)} inputMode="decimal" placeholder="0.00" value={a.amount} onChange={(e) => setAlloc(i, { amount: e.target.value })} />
                  </Field>
                  {many && (
                    <Button variant="text" className="small-text danger-text" onClick={() => set({ allocations: r.allocations.filter((_, j) => j !== i) })}>
                      {t("rc.delLine")}
                    </Button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        <div className="row under-field-row">
          {!r.split ? (
            r.allocations.length < LIMITS.allocationsPerReceipt && (
              <Button
                variant="text"
                className="small-text"
                onClick={() =>
                  set({
                    split: true,
                    allocations: [
                      ...r.allocations.map((x) => (autoAllocation(r) ? { ...x, amount: r.receiptAmount } : x)),
                      { key: newKey("a"), itemCode: "", description: "", amount: "" },
                    ],
                  })
                }
              >
                {t("rc.split")}
              </Button>
            )
          ) : (
            <>
              {r.allocations.length < LIMITS.allocationsPerReceipt && (
                <Button
                  variant="text"
                  className="small-text"
                  onClick={() => set({ allocations: [...r.allocations, { key: newKey("a"), itemCode: "", description: "", amount: "" }] })}
                >
                  {t("rc.addLine")}
                </Button>
              )}
              <Button variant="text" className="small-text" onClick={() => set({ split: false, allocations: r.allocations.slice(0, 1) })}>
                {t("rc.unsplit")}
              </Button>
            </>
          )}
        </div>
        {!autoAllocation(r) && (
          <p className="receipt-claimed">
            {t("rc.claimed")} <strong>{formatCents(claimed)}</strong>
          </p>
        )}
      </div>

      </div>

      {job && (
        <ScannerEntry
          key={job.id}
          initialFile={job.file}
          source={job.source}
          receivedAt={job.receivedAt}
          revision={!!p.revision}
          publicDevice={!!p.publicDevice}
          maxPages={Math.max(1, room)}
          onDone={(files) => {
            if (files.length) p.onAddFiles(files.slice(0, Math.max(0, room)));
            nextJob();
          }}
          onClose={() => setQueue([])}
        />
      )}

      <Sheet
        open={askDelete}
        title={t("rc.delTitle", { n })}
        destructive
        confirmLabel={t("c.delete")}
        onCancel={() => setAskDelete(false)}
        onConfirm={() => {
          setAskDelete(false);
          p.onRemove();
        }}
        fallbackFocus={p.fallbackFocus}
      >
        <p>{t("rc.delBody")}</p>
      </Sheet>
      <Sheet
        open={!!askFile}
        title={t("rc.lastTitle")}
        destructive
        confirmLabel={t("c.delete")}
        onCancel={() => setAskFile(null)}
        onConfirm={() => {
          const f = askFile;
          setAskFile(null);
          if (f) p.onRemoveFile(f);
        }}
        fallbackFocus={() => document.getElementById(id("files"))}
      >
        <p>{t("rc.lastBody")}</p>
      </Sheet>
      <Sheet open={privacyOpen} title={t("pv.title")} onCancel={() => setPrivacyOpen(false)}>
        <dl className="privacy-list">
          <dt>{t("pv.purpose")}</dt>
          <dd>{t("pv.purposeV")}</dd>
          <dt>{t("pv.vendor")}</dt>
          <dd>Google Cloud (Vertex AI)</dd>
          <dt>{t("pv.region")}</dt>
          <dd>{t("pv.regionV")}</dd>
          <dt>{t("pv.sends")}</dt>
          <dd>{t("pv.sendsV")}</dd>
          <dt>{t("pv.stores")}</dt>
          <dd>{t("pv.storesV")}</dd>
          <dt>{t("pv.manual")}</dt>
          <dd>{t("pv.manualV")}</dd>
        </dl>
      </Sheet>
    </Section>
  );
}

/**
 * Greyscale-processing preview of a photo (display only; the uploaded file is unchanged, 6.11). Drawn into a
 * canvas that is released when the preview goes away.
 */
function GrayPreview({ src, maxSide, label }: { src: string; maxSide: number; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const s = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      canvas.width = Math.max(1, Math.round(img.naturalWidth * s));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * s));
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
      grayPreviewPixels(data.data);
      ctx.putImageData(data, 0, 0);
    };
    img.src = src;
    return () => {
      cancelled = true;
      img.onload = null;
      img.src = "";
      releaseCanvas(canvas);
    };
  }, [src, maxSide]);
  return <canvas ref={ref} role="img" aria-label={label} />;
}
