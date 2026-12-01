// One receipt card (design.md 8.1 step 3): photos ([영수증 스캔] / [사진첩/파일에서 고르기] / drag & drop), date,
// merchant or [상호 없음], receipt amount, item allocations, [항목 나누기], [일부만 청구], and duplicate notices
// (including the 6.10 own-claim notice with [이 영수증 삭제] / [계속 청구]).
// Every picked or scanned photo goes through the scanner (crop to the receipt) one by one; PDFs are uploaded as is.
// Photo thumbnails show the greyscale-processing preview (display only, 6.11).
// Cards are reordered by dragging the header handle (desktop) or with the ▲/▼ buttons (phones, keyboard, screen readers).
import { lazy, Suspense, useEffect, useRef, useState, type ComponentType, type CSSProperties, type DragEvent } from "react";
import { LIMITS } from "@shared/constants";
import { formatCents, parseDollarsToCents } from "@shared/money";
import { addDays, pacificDate } from "@shared/time";
import type { PubItem } from "../lib/codes";
import { CARD_DRAG_TYPE } from "../lib/reorder";
import {
  autoAllocation,
  claimedCents,
  newKey,
  ownDupNotice,
  receiptProblems,
  withOwnDupReset,
  type OwnCheckResult,
  type UiFile,
  type UiReceipt,
} from "../lib/formModel";
import { grayPreviewPixels, releaseCanvas } from "../lib/images";
import { isOcrBusy, markManual } from "../lib/ocrState";
import { warmOcr } from "../lib/ocrWarm";
import type { ScannerProps } from "./Scanner";

/**
 * The scanner (detection + warp code) is downloaded only on first use. If the download fails, the photo that was
 * just taken is used as it is (8.1: 실패하면 자르지 않은 사진을 그대로 쓴다).
 */
const Scanner = lazy<ComponentType<ScannerProps>>(() =>
  import("./Scanner").catch(() => ({
    default: function ScannerUnavailable(p: ScannerProps) {
      useEffect(() => p.onDone([p.initialFile]), []); // eslint-disable-line react-hooks/exhaustive-deps
      return null;
    },
  })),
);

export type ConflictKind = "same_file" | "same_file_in_claim" | "same_info" | "same_info_in_claim";

const CONFLICT_TEXT: Record<ConflictKind, string> = {
  same_file: "이미 청구된 영수증 파일입니다. 이 파일을 빼야 제출할 수 있습니다.",
  same_file_in_claim: "이 청구서의 다른 영수증 카드와 같은 파일입니다. 한 카드에서 빼 주세요.",
  same_info: "이미 청구된 영수증과 날짜·금액·상호가 같습니다. 다른 거래라면 [다른 영수증입니다]를 눌러 주세요.",
  same_info_in_claim: "이 청구서의 다른 카드와 날짜·금액·상호가 같습니다. 다른 거래라면 [다른 영수증입니다]를 눌러 주세요.",
};

interface Props {
  index: number;
  count: number;
  receipt: UiReceipt;
  items: PubItem[];
  conflicts: ConflictKind[];
  unavailableItems: Set<string>;
  showErrors: boolean;
  onChange: (r: UiReceipt) => void;
  onRemove: () => void;
  onMove: (dir: -1 | 1) => void;
  /** This card is the one being dragged. */
  dragging?: boolean;
  /** Where the dragged card would land relative to this card. */
  dropMark?: "before" | "after" | null;
  onCardDragStart?: () => void;
  onCardDragOver?: (after: boolean) => void;
  onCardDrop?: (after: boolean) => void;
  onCardDragEnd?: () => void;
  onAddFiles: (files: File[]) => void;
  onRemoveFile: (f: UiFile) => void;
  onOpenFile: (f: UiFile) => void;
  /** 6.10 own-claim check result for the card's CURRENT date/amount/merchant (null: none or stale). */
  ownDup?: OwnCheckResult | null;
  /** [이 영수증 삭제]: drop this card (the only card is replaced by an empty one). */
  onDropReceipt?: () => void;
  /** 6.9.1: show the one-line auto-read notice under the photo buttons (ocrAvailable). */
  ocrHint?: boolean;
  /** Draft id, for the auto-read warm-up ping when a scan or pick starts (6.9.3 깨우기). */
  draftId?: string;
}

interface ScanJob {
  id: number;
  file: File;
  source: "camera" | "file";
}
let scanSeq = 0;

export const receiptCardDomId = (receiptId: string) => `receipt-card-${receiptId}`;


const isCardDrag = (e: DragEvent) => Array.from(e.dataTransfer.types).includes(CARD_DRAG_TYPE);
/** Lower half of the card → drop after it, upper half → before it. */
const isAfter = (e: DragEvent<HTMLElement>) => {
  const box = e.currentTarget.getBoundingClientRect();
  return e.clientY > box.top + box.height / 2;
};

/** Anything typed or attached in this receipt block (delete asks first only then). */
function hasContent(r: UiReceipt): boolean {
  return (
    r.files.length > 0 ||
    !!r.receiptDate ||
    !!r.merchant ||
    r.noMerchant ||
    !!r.receiptAmount ||
    r.partial ||
    r.allocations.some((a) => !!a.itemCode || !!a.description || !!a.amount)
  );
}

export function ReceiptCard(p: Props) {
  const r = p.receipt;
  // Changing date, amount or merchant clears [계속 청구] (6.10 처리 흐름 6); the old check result goes stale too.
  // Fields the user changes are never overwritten by auto-read again (6.9.1).
  const set = (patch: Partial<UiReceipt>) => p.onChange(markManual(r, withOwnDupReset(r, patch)));
  const own = p.ownDup ? ownDupNotice(p.ownDup) : null;
  const ownKind = p.ownDup?.matches.some((m) => m.strength === "strong") ? "own_strong" : "own_weak";
  const albumRef = useRef<HTMLInputElement>(null);
  const scanRef = useRef<HTMLInputElement>(null);
  // Photos waiting for the scanner, one at a time ("camera": [영수증 스캔], "file": picked or dropped).
  const [queue, setQueue] = useState<ScanJob[]>([]);
  const cardRef = useRef<HTMLElement>(null);
  const [over, setOver] = useState(false);
  const today = pacificDate(new Date());
  const problems = p.showErrors ? receiptProblems(r, today) : [];
  const has = (field: string) => problems.some((x) => x.field === field || x.field.startsWith(field + "."));
  // 6.9.1: while the photo is being read, the three fields are locked and "읽는 중…" is shown.
  const busy = isOcrBusy(r, !!p.ocrHint);
  const receiptCents = parseDollarsToCents(r.receiptAmount);
  const claimed = claimedCents(r);
  const isPartial = receiptCents !== null && claimed > 0 && claimed < receiptCents;
  const old = r.receiptDate && r.receiptDate < addDays(today, -365);
  const room = LIMITS.filesPerReceipt - r.files.length;
  const canAddFile = room > 0 && queue.length === 0;
  const infoConflict = p.conflicts.includes("same_info") || p.conflicts.includes("same_info_in_claim");

  /** Picked or dropped files: PDFs (and other non-images) upload as they are; photos go to the scanner one by one. */
  const pick = (list: FileList | null) => {
    if (!list?.length) return;
    warmOcr(p.draftId, !!p.ocrHint);
    const files = [...list].slice(0, Math.max(0, room - queue.length));
    const direct = files.filter((f) => !f.type.startsWith("image/"));
    const photos = files.filter((f) => f.type.startsWith("image/"));
    if (direct.length) p.onAddFiles(direct);
    if (photos.length) setQueue((q) => [...q, ...photos.map((file) => ({ id: ++scanSeq, file, source: "file" as const }))]);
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

  return (
    <section
      ref={cardRef}
      id={receiptCardDomId(r.receiptId)}
      tabIndex={-1}
      className={`card receipt-card${p.conflicts.length ? " has-conflict" : ""}${p.dragging ? " dragging" : ""}${p.dropMark ? ` drop-${p.dropMark}` : ""}`}
      aria-label={`영수증 ${p.index + 1}`}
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
      <div className="row">
        {p.count > 1 && (
          <span
            className="drag-handle hide-phone"
            draggable
            title="끌어서 순서 바꾸기"
            aria-hidden="true"
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData(CARD_DRAG_TYPE, r.receiptId);
              if (cardRef.current) e.dataTransfer.setDragImage(cardRef.current, 24, 24);
              p.onCardDragStart?.();
            }}
            onDragEnd={() => p.onCardDragEnd?.()}
          >
            ⠿
          </span>
        )}
        <h3 style={{ margin: 0 }}>영수증 {p.index + 1}</h3>
        <span className="spacer" />
        <button className="btn ghost" aria-label="위로" disabled={p.index === 0} onClick={() => p.onMove(-1)}>▲</button>
        <button className="btn ghost" aria-label="아래로" disabled={p.index === p.count - 1} onClick={() => p.onMove(1)}>▼</button>
        <button
          className="btn ghost"
          aria-label="영수증 삭제"
          onClick={() => {
            // Deleting clears everything in this receipt block; ask only when there is something to lose.
            if (hasContent(r) && !window.confirm("이 영수증의 내용을 모두 지울까요?")) return;
            p.onRemove();
          }}
        >
          삭제
        </button>
      </div>

      {p.conflicts.map((k) => (
        <p key={k} className="error conflict-text">{CONFLICT_TEXT[k]}</p>
      ))}
      {own && (
        <div className={own.ask ? "own-dup-notice ask" : "own-dup-notice muted"} role="status">
          {own.lines.map((t) => (
            <span key={t}>{t}</span>
          ))}
          {own.ask && !r.duplicateAck && (
            <span className="row">
              <button className="btn" onClick={() => p.onDropReceipt?.()}>이 영수증 삭제</button>
              <button className="btn" onClick={() => set({ duplicateAck: { kind: ownKind, reason: "" } })}>계속 청구</button>
            </span>
          )}
        </div>
      )}
      {r.duplicateAck && (
        <div className="field">
          <label>계속 청구하는 이유 (10자 이상)</label>
          <textarea
            rows={2}
            maxLength={LIMITS.reasonMaxLen}
            value={r.duplicateAck.reason}
            onChange={(e) => set({ duplicateAck: { ...r.duplicateAck!, reason: e.target.value } })}
            placeholder="예: 같은 영수증의 나머지 금액을 다른 부서에 청구합니다"
          />
          {has("duplicateAck") && <span className="err">계속 청구하는 이유를 10자 이상 적어 주세요.</span>}
          <button className="btn ghost" onClick={() => set({ duplicateAck: null })}>계속 청구 취소</button>
        </div>
      )}
      {infoConflict && r.exceptionReason === null && !r.duplicateAck?.reason.trim() && (
        <button className="btn" onClick={() => set({ exceptionReason: "" })}>다른 영수증입니다</button>
      )}
      {r.exceptionReason !== null && (
        <div className="field">
          <label>다른 영수증인 이유 (10자 이상)</label>
          <textarea rows={2} maxLength={LIMITS.reasonMaxLen} value={r.exceptionReason} onChange={(e) => set({ exceptionReason: e.target.value })} placeholder="예: 같은 날 같은 가게에서 두 번 따로 결제했습니다" />
          {has("exceptionReason") && <span className="err">다른 영수증인 이유를 10자 이상 적어 주세요.</span>}
          <button className="btn ghost" onClick={() => set({ exceptionReason: null })}>예외 요청 취소</button>
        </div>
      )}

      <div className="receipt-grid">
        <div
          className={`receipt-files${over ? " over" : ""}`}
          onDragOver={(e) => {
            if (isCardDrag(e) || !canAddFile) return;
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => (canAddFile ? onDrop(e) : undefined)}
        >
          {r.files.length > 0 && (
            <div className="file-thumbs">
              {r.files.map((f) => {
                const photo = f.kind === "new" && f.previewUrl && f.contentType.startsWith("image/");
                return (
                  <div key={f.key} className="file-thumb">
                    <button className="thumb-open" onClick={() => p.onOpenFile(f)} disabled={f.status !== "done"} aria-label="영수증 보기">
                      {photo ? (
                        <GrayPreview src={f.previewUrl!} maxSide={192} label="영수증 (흑백 보관 미리 보기)" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                      ) : (
                        <span>{f.contentType === "application/pdf" ? "PDF" : "사진"}</span>
                      )}
                    </button>
                    {f.status === "uploading" && <span className="muted">올리는 중…</span>}
                    {f.status === "error" && <span className="error">{f.error}</span>}
                    <button className="btn ghost" aria-label="사진 삭제" onClick={() => p.onRemoveFile(f)}>삭제</button>
                  </div>
                );
              })}
            </div>
          )}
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
                  if (f) setQueue((q) => [...q, { id: ++scanSeq, file: f, source: "camera" }]);
                }}
              />
              <div className="row photo-buttons">
                <button
                  className="btn primary"
                  onClick={() => {
                    warmOcr(p.draftId, !!p.ocrHint);
                    scanRef.current?.click();
                  }}
                >
                  영수증 스캔
                </button>
                <button
                  className="btn"
                  onClick={() => {
                    warmOcr(p.draftId, !!p.ocrHint);
                    albumRef.current?.click();
                  }}
                >
                  사진첩/파일에서 고르기
                </button>
              </div>
            </>
          )}
          {p.ocrHint && <p className="muted small-line">사진에서 날짜·상호·금액을 자동으로 읽습니다.</p>}
          {has("files") && <span className="err">{problems.find((x) => x.field === "files")?.text}</span>}
        </div>

        <div className="receipt-fields" aria-busy={busy}>
          {busy && (
            <p className="ocr-busy" role="status">
              <span className="spinner" aria-hidden="true" /> 영수증을 읽는 중…
            </p>
          )}
          <div className="field">
            <label htmlFor={`${r.receiptId}-date`}>영수증 날짜</label>
            <input id={`${r.receiptId}-date`} type="date" max={today} value={r.receiptDate} disabled={busy} onChange={(e) => set({ receiptDate: e.target.value })} />
            {old && <span className="hint warn">1년 넘은 영수증입니다.</span>}
            {has("receiptDate") && <span className="err">{problems.find((x) => x.field === "receiptDate")?.text}</span>}
          </div>
          <div className="field">
            <label htmlFor={`${r.receiptId}-merchant`}>상호</label>
            <input
              id={`${r.receiptId}-merchant`}
              value={r.noMerchant ? "" : r.merchant}
              disabled={busy || r.noMerchant}
              maxLength={LIMITS.merchantMaxLen}
              placeholder="예: Costco"
              onChange={(e) => set({ merchant: e.target.value })}
            />
            <label className="row" style={{ fontWeight: 400 }}>
              <input type="checkbox" checked={r.noMerchant} disabled={busy} onChange={(e) => set({ noMerchant: e.target.checked })} />
              상호 없음
            </label>
            {has("merchant") && <span className="err">{problems.find((x) => x.field === "merchant")?.text}</span>}
          </div>
          <div className="field">
            <label htmlFor={`${r.receiptId}-amount`}>영수증 금액 ($)</label>
            <input
              id={`${r.receiptId}-amount`}
              inputMode="decimal"
              placeholder="0.00"
              value={r.receiptAmount}
              disabled={busy}
              onChange={(e) => set({ receiptAmount: e.target.value })}
            />
            {has("receiptAmount") && <span className="err">{problems.find((x) => x.field === "receiptAmount")?.text}</span>}
          </div>

          {r.allocations.map((a, i) => (
            <div key={a.key} className={`alloc${p.unavailableItems.has(a.itemCode) ? " alloc-bad" : ""}`}>
              <div className="field">
                <label>{r.allocations.length > 1 ? `지출 항목 ${i + 1}` : "지출 항목"}</label>
                <select value={a.itemCode} disabled={p.items.length === 0} onChange={(e) => setAlloc(i, { itemCode: e.target.value })}>
                  <option value="">{p.items.length === 0 ? "먼저 위쪽에서 부서를 고르세요" : "지출 항목을 고르세요"}</option>
                  {p.unavailableItems.has(a.itemCode) && <option value={a.itemCode}>{a.itemCode} (지금은 청구할 수 없음)</option>}
                  {p.items.map((it) => (
                    <option key={it.code} value={it.code}>{it.code} {it.name}</option>
                  ))}
                </select>
                {p.unavailableItems.has(a.itemCode) && <span className="err">사용이 중지된 항목입니다. 다시 골라 주세요.</span>}
              </div>
              <div className="field">
                <label>사용 내역</label>
                <input maxLength={LIMITS.descriptionMaxLen} value={a.description} placeholder="예: VIP 집회 다과" onChange={(e) => setAlloc(i, { description: e.target.value })} />
              </div>
              {!autoAllocation(r) && (
                <div className="row">
                  <div className="field" style={{ flex: 1 }}>
                    <label>청구 금액 ($)</label>
                    <input inputMode="decimal" placeholder="0.00" value={a.amount} onChange={(e) => setAlloc(i, { amount: e.target.value })} />
                  </div>
                  {r.allocations.length > 1 && (
                    <button className="btn ghost" onClick={() => set({ allocations: r.allocations.filter((_, j) => j !== i) })}>줄 삭제</button>
                  )}
                </div>
              )}
              {has(`alloc.${i}`) && <span className="err">{problems.find((x) => x.field === `alloc.${i}`)?.text}</span>}
            </div>
          ))}
          <div className="row">
            {r.allocations.length < LIMITS.allocationsPerReceipt && (
              <button
                className="btn"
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
                항목 나누기
              </button>
            )}
            {!r.partial ? (
              <button className="btn" onClick={() => set({ partial: true, allocations: r.allocations.map((x) => ({ ...x, amount: x.amount || r.receiptAmount })) })}>
                일부만 청구
              </button>
            ) : (
              <button className="btn ghost" onClick={() => set({ partial: false, partialReason: "" })}>전액 청구로 되돌리기</button>
            )}
          </div>
          {has("allocations") && <span className="err">{problems.find((x) => x.field === "allocations")?.text}</span>}
          {isPartial && (
            <div className="field">
              <label>영수증 금액보다 적게 청구하는 이유 (5자 이상)</label>
              <input maxLength={LIMITS.reasonMaxLen} value={r.partialReason} placeholder="예: 개인 구매분 제외" onChange={(e) => set({ partialReason: e.target.value })} />
              {has("partialReason") && <span className="err">{problems.find((x) => x.field === "partialReason")?.text}</span>}
            </div>
          )}
          <p className="receipt-claimed">
            이 영수증 청구 금액: <strong>{formatCents(claimed)}</strong>
            {isPartial && <span className="badge warn" style={{ marginLeft: 6 }}>일부만 청구</span>}
          </p>
        </div>
      </div>
      {job && (
        <Suspense fallback={<div role="status" className="muted">스캐너 준비 중…</div>}>
          <Scanner
            key={job.id}
            initialFile={job.file}
            source={job.source}
            maxPages={job.source === "camera" ? Math.max(1, room) : 1}
            onDone={(files) => {
              if (files.length) p.onAddFiles(files.slice(0, Math.max(0, room)));
              nextJob();
            }}
            onClose={() => setQueue([])}
          />
        </Suspense>
      )}
    </section>
  );
}

/**
 * Greyscale-processing preview of a photo (display only; the uploaded file is unchanged, 6.11). Drawn into a
 * canvas that is released when the preview goes away.
 */
function GrayPreview({ src, maxSide, label, style }: { src: string; maxSide: number; label: string; style?: CSSProperties }) {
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
  return <canvas ref={ref} role="img" aria-label={label} style={style} />;
}
