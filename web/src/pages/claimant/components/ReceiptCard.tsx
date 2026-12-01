// One receipt card (design.md 8.1 step 3): files ([영수증 스캔] / camera / album / picker / drag & drop), date,
// merchant or [상호 없음], receipt amount, item allocations, [항목 나누기], [일부만 청구], and duplicate notices
// (including the 6.10 own-claim notice with [이 영수증 빼기] / [계속 청구]).
// Photos show a greyscale-processing preview (display only, 6.11) with a per-photo [컬러로 보관] toggle.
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
import {
  PROV_TEXT,
  isMixedCard,
  koreanDateText,
  markManual,
  needsConfirm,
  phaseText,
  provOf,
  readValueText,
  readablePhotos,
  renewVisible,
  retryVisible,
  suggestionFor,
  type OcrField,
} from "../lib/ocrState";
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
  same_info: "이미 청구된 영수증과 날짜·금액·상호가 같습니다. 실제로 다른 거래라면 [다른 영수증입니다]를 눌러 이유를 적어 주세요.",
  same_info_in_claim:
    "이 청구서의 다른 카드와 날짜·금액·상호가 같습니다. 서로 다른 거래라면 같은 정보의 카드마다 [다른 영수증입니다]에 이유를 적어 주세요.",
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
  /** [이 영수증 빼기]: drop this card (the only card is replaced by an empty one). */
  onDropReceipt?: () => void;
  /** 6.9 auto-read actions for this card (absent when the feature is not offered). */
  ocr?: OcrCardUi | null;
}

export interface OcrCardUi {
  /** Clock for the [다시 읽기] visibility (retryAfter). */
  now: number;
  /** The switch is on (status lines and read buttons are shown only then). */
  on: boolean;
  onConfirm: () => void;
  onApply: (f: OcrField) => void;
  onRetry: () => void;
  onRenew: () => void;
}

export const receiptCardDomId = (receiptId: string) => `receipt-card-${receiptId}`;


const isCardDrag = (e: DragEvent) => Array.from(e.dataTransfer.types).includes(CARD_DRAG_TYPE);
/** Lower half of the card → drop after it, upper half → before it. */
const isAfter = (e: DragEvent<HTMLElement>) => {
  const box = e.currentTarget.getBoundingClientRect();
  return e.clientY > box.top + box.height / 2;
};

export function ReceiptCard(p: Props) {
  const r = p.receipt;
  // Changing date, amount or merchant clears [계속 청구] (6.10 처리 흐름 6); the old check result goes stale too.
  // Fields the user changes become 직접 입력 (6.9.1 입력칸의 출처).
  const set = (patch: Partial<UiReceipt>) => p.onChange(markManual(r, withOwnDupReset(r, patch)));
  const own = p.ownDup ? ownDupNotice(p.ownDup) : null;
  const ownKind = p.ownDup?.matches.some((m) => m.strength === "strong") ? "own_strong" : "own_weak";
  const camRef = useRef<HTMLInputElement>(null);
  const albumRef = useRef<HTMLInputElement>(null);
  const scanRef = useRef<HTMLInputElement>(null);
  const [scanFile, setScanFile] = useState<File | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  const [over, setOver] = useState(false);
  const today = pacificDate(new Date());
  const problems = p.showErrors ? receiptProblems(r, today) : [];
  const has = (field: string) => problems.some((x) => x.field === field || x.field.startsWith(field + "."));
  const receiptCents = parseDollarsToCents(r.receiptAmount);
  const claimed = claimedCents(r);
  const isPartial = receiptCents !== null && claimed > 0 && claimed < receiptCents;
  const old = r.receiptDate && r.receiptDate < addDays(today, -365);
  const canAddFile = r.files.length < LIMITS.filesPerReceipt;
  const infoConflict = p.conflicts.includes("same_info") || p.conflicts.includes("same_info_in_claim");

  const setFile = (key: string, patch: Partial<UiFile>) => set({ files: r.files.map((f) => (f.key === key ? { ...f, ...patch } : f)) });
  const photos = r.files.filter((f) => f.kind === "new" && f.contentType.startsWith("image/") && f.previewUrl);

  const pick = (list: FileList | null) => {
    if (!list?.length) return;
    p.onAddFiles([...list].slice(0, LIMITS.filesPerReceipt - r.files.length));
  };
  const onDrop = (e: DragEvent) => {
    if (isCardDrag(e)) return; // a card dropped on the file zone: let the card handler below reorder
    e.preventDefault();
    setOver(false);
    pick(e.dataTransfer.files);
  };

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
        <button className="btn ghost" onClick={p.onRemove} disabled={p.count === 1}>삭제</button>
      </div>

      {p.conflicts.map((k) => (
        <p key={k} className="error conflict-text">{CONFLICT_TEXT[k]}</p>
      ))}
      {own && (
        <div
          className={own.ask ? "own-dup-notice" : "own-dup-notice muted"}
          role="status"
          style={own.ask ? { background: "#fff7e0", border: "1px solid #f0c36d", borderRadius: 8, padding: "0.5rem 0.75rem" } : undefined}
        >
          {own.lines.map((t) => (
            <p key={t} style={{ margin: "0.2rem 0" }}>{t}</p>
          ))}
          {own.ask && !r.duplicateAck && (
            <div className="row">
              <button className="btn" onClick={() => p.onDropReceipt?.()}>이 영수증 빼기</button>
              <button className="btn" onClick={() => set({ duplicateAck: { kind: ownKind, reason: "" } })}>계속 청구</button>
            </div>
          )}
        </div>
      )}
      {r.duplicateAck && (
        <div className="field">
          <label>계속 청구하는 이유 (10자 이상, 부장·위원장·재정부에게 전달됩니다)</label>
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
          <label>다른 영수증인 이유 (10자 이상, 재정부가 확인합니다)</label>
          <textarea rows={2} maxLength={LIMITS.reasonMaxLen} value={r.exceptionReason} onChange={(e) => set({ exceptionReason: e.target.value })} placeholder="예: 같은 날 같은 가게에서 두 번 따로 결제했습니다" />
          {has("exceptionReason") && <span className="err">다른 영수증인 이유를 10자 이상 적어 주세요.</span>}
          <button className="btn ghost" onClick={() => set({ exceptionReason: null })}>예외 요청 취소</button>
        </div>
      )}

      <div className="receipt-grid">
        <div className="receipt-files">
          <div className="file-thumbs">
            {r.files.map((f) => {
              const photo = f.kind === "new" && f.previewUrl && f.contentType.startsWith("image/");
              return (
                <div key={f.key} className="file-thumb">
                  <button className="thumb-open" onClick={() => p.onOpenFile(f)} disabled={f.status !== "done"} aria-label="영수증 보기">
                    {photo && !f.colorKeep ? (
                      <GrayPreview src={f.previewUrl!} maxSide={192} label="영수증 (흑백 보관 미리 보기)" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                    ) : f.previewUrl && f.contentType.startsWith("image/") ? (
                      <img src={f.previewUrl} alt="영수증" />
                    ) : (
                      <span>{f.contentType === "application/pdf" ? "PDF" : "사진"}</span>
                    )}
                  </button>
                  {f.status === "uploading" && <span className="muted">올리는 중…</span>}
                  {f.status === "error" && <span className="error">{f.error}</span>}
                  {photo && f.status !== "error" && (
                    <button
                      className="btn ghost"
                      aria-pressed={!!f.colorKeep}
                      title="글씨가 흐리거나 도장·형광펜 색이 중요하면 켜 주세요"
                      onClick={() => setFile(f.key, { colorKeep: !f.colorKeep })}
                    >
                      {f.colorKeep ? "✓ 컬러로 보관" : "컬러로 보관"}
                    </button>
                  )}
                  <button className="btn ghost" onClick={() => p.onRemoveFile(f)}>빼기</button>
                </div>
              );
            })}
          </div>
          {canAddFile && (
            <>
              <input ref={camRef} type="file" accept="image/*" capture="environment" hidden onChange={(e) => (pick(e.target.files), (e.target.value = ""))} />
              <input ref={albumRef} type="file" accept="image/*,application/pdf" multiple hidden onChange={(e) => (pick(e.target.files), (e.target.value = ""))} />
              {/* [영수증 스캔] phase 1: take one photo (same camera input as [사진 찍기]), then the scanner crops it. */}
              <input
                ref={scanRef}
                type="file"
                accept="image/*"
                capture="environment"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) setScanFile(f);
                }}
              />
              <div className="row only-phone">
                <button className="btn primary" onClick={() => scanRef.current?.click()}>영수증 스캔</button>
                <button className="btn" onClick={() => camRef.current?.click()}>사진 찍기</button>
                <button className="btn" onClick={() => albumRef.current?.click()}>사진첩/파일에서 고르기</button>
              </div>
              <p className="muted only-phone" style={{ margin: 0 }}>어두운 바탕 위에 영수증을 펴 놓고 찍으면 잘 인식됩니다.</p>
              <div
                className={`dropzone hide-phone${over ? " over" : ""}`}
                onDragOver={(e) => {
                  if (isCardDrag(e)) return;
                  e.preventDefault();
                  setOver(true);
                }}
                onDragLeave={() => setOver(false)}
                onDrop={onDrop}
              >
                <p style={{ margin: "0 0 0.5rem" }}>영수증 사진이나 PDF를 여기에 끌어다 놓거나</p>
                <button className="btn" onClick={() => albumRef.current?.click()}>파일 고르기</button>
              </div>
            </>
          )}
          {photos.length > 0 && (
            <p className="muted" style={{ margin: 0 }}>
              사진은 흑백으로 줄여 보관합니다. 글씨가 잘 보이는지 확인해 주세요. 흐리거나 도장·형광펜 색이 중요하면 [컬러로 보관]을 눌러 주세요.
            </p>
          )}
          {photos.length > 0 && (
            <details>
              <summary>흑백 보관 미리 보기 크게 보기</summary>
              {photos.map((f, i) => (
                <div key={f.key} style={{ margin: "0.5rem 0" }}>
                  {f.colorKeep ? (
                    <img src={f.previewUrl} alt={`사진 ${i + 1} (컬러로 보관)`} style={{ maxWidth: "100%" }} />
                  ) : (
                    <GrayPreview src={f.previewUrl!} maxSide={1000} label={`사진 ${i + 1} (흑백 보관 미리 보기)`} style={{ maxWidth: "100%" }} />
                  )}
                </div>
              ))}
            </details>
          )}
          <p className="muted" style={{ margin: 0 }}>
            긴 영수증은 사진을 3장까지 나눠 찍어 붙이거나, [컬러로 보관]·원래 PDF를 올려 주세요. PDF는 20쪽까지 그대로 보관합니다.
          </p>
          {has("files") && <span className="err">{problems.find((x) => x.field === "files")?.text}</span>}
        </div>

        <div className="receipt-fields">
          <div className="field">
            <label htmlFor={`${r.receiptId}-date`}>영수증 날짜</label>
            <input
              id={`${r.receiptId}-date`}
              type="date"
              max={today}
              value={r.receiptDate}
              aria-describedby={`${r.receiptId}-receiptDate-prov`}
              onChange={(e) => set({ receiptDate: e.target.value })}
            />
            {r.receiptDate && <span className="hint">{koreanDateText(r.receiptDate)}</span>}
            <OcrFieldNote r={r} f="receiptDate" ocr={p.ocr} />
            {old && <span className="hint warn">1년 넘은 영수증입니다.</span>}
            {has("receiptDate") && <span className="err">{problems.find((x) => x.field === "receiptDate")?.text}</span>}
          </div>
          <div className="field">
            <label htmlFor={`${r.receiptId}-merchant`}>상호 (가게 이름)</label>
            <input
              id={`${r.receiptId}-merchant`}
              value={r.noMerchant ? "" : r.merchant}
              disabled={r.noMerchant}
              maxLength={LIMITS.merchantMaxLen}
              placeholder="예: Costco"
              aria-describedby={`${r.receiptId}-merchant-prov`}
              onChange={(e) => set({ merchant: e.target.value })}
            />
            <OcrFieldNote r={r} f="merchant" ocr={p.ocr} />
            <label className="row" style={{ fontWeight: 400 }}>
              <input type="checkbox" checked={r.noMerchant} onChange={(e) => set({ noMerchant: e.target.checked })} />
              상호 없음 (상호가 없거나 읽을 수 없는 증빙, 재정부가 확인합니다)
            </label>
            {has("merchant") && <span className="err">{problems.find((x) => x.field === "merchant")?.text}</span>}
          </div>
          <div className="field">
            <label htmlFor={`${r.receiptId}-amount`}>영수증 금액 (영수증에 찍힌 총액, $)</label>
            <input
              id={`${r.receiptId}-amount`}
              inputMode="decimal"
              placeholder="0.00"
              value={r.receiptAmount}
              aria-describedby={`${r.receiptId}-receiptAmount-prov`}
              onChange={(e) => set({ receiptAmount: e.target.value })}
            />
            <OcrFieldNote r={r} f="receiptAmount" ocr={p.ocr} />
            {has("receiptAmount") && <span className="err">{problems.find((x) => x.field === "receiptAmount")?.text}</span>}
          </div>

          {r.allocations.map((a, i) => (
            <div key={a.key} className={`alloc${p.unavailableItems.has(a.itemCode) ? " alloc-bad" : ""}`}>
              <div className="field">
                <label>{r.allocations.length > 1 ? `항목 ${i + 1}` : "항목"}</label>
                <select value={a.itemCode} onChange={(e) => setAlloc(i, { itemCode: e.target.value })}>
                  <option value="">항목을 고르세요</option>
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
                    <button className="btn ghost" onClick={() => set({ allocations: r.allocations.filter((_, j) => j !== i) })}>줄 빼기</button>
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
              r.allocations.length === 1 && !r.split && (
                <button className="btn ghost" onClick={() => set({ partial: false, partialReason: "" })}>전액 청구로 되돌리기</button>
              )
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
      {p.ocr && <OcrCardPanel r={r} ocr={p.ocr} onOpenFile={p.onOpenFile} />}
      {scanFile && (
        <Suspense fallback={<div role="status" className="muted">스캐너 준비 중…</div>}>
          <Scanner
            initialFile={scanFile}
            maxPages={Math.max(1, LIMITS.filesPerReceipt - r.files.length)}
            onDone={(files) => {
              setScanFile(null);
              if (files.length) p.onAddFiles(files.slice(0, LIMITS.filesPerReceipt - r.files.length));
            }}
            onClose={() => setScanFile(null)}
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

/**
 * Field provenance as text (never colour only) + the read value when it differs from a filled field (6.9.1). The
 * merchant is rendered as plain text by React (never as HTML).
 */
function OcrFieldNote({ r, f, ocr }: { r: UiReceipt; f: OcrField; ocr?: OcrCardUi | null }) {
  const prov = provOf(r, f);
  const id = `${r.receiptId}-${f}-prov`;
  const showManual = prov === "manual" && !!r.ocr?.read;
  const sug = ocr ? suggestionFor(r, f) : null;
  return (
    <>
      {(prov !== "manual" || showManual) && (
        <span id={id} className={`ocr-prov ocr-prov-${prov}`}>
          {PROV_TEXT[prov]}
        </span>
      )}
      {prov === "manual" && !showManual && <span id={id} hidden />}
      {sug !== null && ocr && (
        <span className="ocr-suggest">
          {isMixedCard(r) ? "새 사진에서 읽은 값" : "영수증에서 읽은 값"}: <span className="ocr-value">{readValueText(f, sug)}</span>{" "}
          <button type="button" className="btn ghost" onClick={() => ocr.onApply(f)}>
            사진과 일치, 적용
          </button>
        </span>
      )}
    </>
  );
}

/** Card-level auto-read status, [다시 읽기] / [새로 읽기], and the photo + values check with [사진과 확인했습니다]. */
function OcrCardPanel({ r, ocr, onOpenFile }: { r: UiReceipt; ocr: OcrCardUi; onOpenFile: (f: UiFile) => void }) {
  const text = ocr.on ? phaseText(r.ocr) : null;
  const confirm = needsConfirm(r);
  const photos = readablePhotos(r);
  const mixed = isMixedCard(r);
  return (
    <>
      {text && (
        <p className="muted ocr-status" role="status" aria-live="polite" style={{ margin: 0 }}>
          {text}{" "}
          {ocr.on && retryVisible(r.ocr, ocr.now) && (
            <button type="button" className="btn ghost" onClick={ocr.onRetry}>
              다시 읽기
            </button>
          )}
          {ocr.on && renewVisible(r.ocr) && (
            <button type="button" className="btn ghost" onClick={ocr.onRenew}>
              새로 읽기
            </button>
          )}
        </p>
      )}
      {confirm && (
        <div className="ocr-confirm" role="group" aria-label="자동 입력 확인">
          <p style={{ margin: "0 0 0.4rem" }}>
            <strong>자동 입력 · 확인 필요</strong> 사진과 값을 대조해 주세요.{mixed ? " (새 사진에서 읽은 값)" : ""}
          </p>
          <div className="ocr-confirm-body">
            <div className="ocr-confirm-photos">
              {photos.map((f, i) => (
                <button key={f.key} type="button" className="thumb-open" onClick={() => onOpenFile(f)} aria-label={`사진 ${i + 1} 크게 보기`}>
                  {f.previewUrl ? <img src={f.previewUrl} alt={`영수증 사진 ${i + 1}`} /> : <span>사진</span>}
                </button>
              ))}
            </div>
            <dl className="ocr-confirm-values">
              <dt>금액</dt>
              <dd>
                {r.receiptAmount ? readValueText("receiptAmount", r.receiptAmount) : "(비어 있음)"} <span className="muted">· {PROV_TEXT[provOf(r, "receiptAmount")]}</span>
              </dd>
              <dt>날짜</dt>
              <dd>
                {r.receiptDate ? koreanDateText(r.receiptDate) : "(비어 있음)"} <span className="muted">· {PROV_TEXT[provOf(r, "receiptDate")]}</span>
              </dd>
              <dt>상호</dt>
              <dd>
                {r.noMerchant ? "[상호 없음]" : r.merchant || "(비어 있음)"} <span className="muted">· {PROV_TEXT[provOf(r, "merchant")]}</span>
              </dd>
            </dl>
          </div>
          <button type="button" className="btn primary" onClick={ocr.onConfirm}>
            사진과 확인했습니다
          </button>
        </div>
      )}
    </>
  );
}
