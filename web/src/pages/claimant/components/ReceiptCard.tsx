// One receipt card (design.md 8.1 step 3, 8.3.4 ③ and 8.3.4-1 ③ 영수증 카드).
//   - Title "영수증 N" + [⋯] menu ("영수증 N 옵션": 위로·아래로 옮기기, 이 영수증 삭제 — with a confirm sheet when the card
//     has content; the only card is left as an empty card). Desktop also keeps the drag handle for reordering.
//   - Warnings on top: duplicate conflicts (6.8), the own-claim notice with [이 영수증 삭제] / [계속 청구] (6.10).
//   - Photo strip: 72×96 thumbnails (✕ = "사진 삭제") and two dashed tiles [영수증 스캔] / [사진첩/파일에서 고르기]; above
//     them one line "AI로 날짜·상호·금액을 추출합니다." + [자세히] (privacy details sheet, 10.4). Every photo goes
//     through the scanner one by one; PDFs are uploaded as they are. Thumbnails show the greyscale preview (6.11).
//   - While the photos are read: "영수증을 읽는 중…" and date/merchant/amount locked (max 20 s, I1).
//   - Deleting the last photo/PDF of a card with values asks first (I8), since the card values are cleared with it.
//   - 일부만 청구 under the amount, 항목 나누기 under the item: small text buttons; [전액 청구로 되돌리기] / [나누기 취소]
//     appear in the same place.
import { lazy, Suspense, useEffect, useRef, useState, type ComponentType, type DragEvent } from "react";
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
import type { ScannerProps } from "./Scanner";

export { receiptCardDomId };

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

/** "same_receipt" is a display marker (1.17 ② 보조 판정 "매우 높음"), always together with a same_info kind. */
export type ConflictKind = "same_file" | "same_file_in_claim" | "same_info" | "same_info_in_claim" | "same_receipt";

const CONFLICT_TEXT: Record<ConflictKind, string> = {
  same_receipt: "같은 영수증으로 보입니다.",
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
  onAddFiles: (files: File[]) => void;
  /** Remove one attachment (the confirm for the last one is done here). */
  onRemoveFile: (f: UiFile) => void;
  onOpenFile: (f: UiFile) => void;
  /** 6.10 own-claim check result for the card's CURRENT date/amount/merchant (null: none or stale). */
  ownDup?: OwnCheckResult | null;
  /** [이 영수증 삭제] in the own-claim notice: drop this card. */
  onDropReceipt?: () => void;
  /** 6.9.1: auto-read is on (ocrAvailable): the one-line notice, reading indicator and lock. */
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
  const r = p.receipt;
  const rid = r.receiptId;
  const n = p.index + 1;
  // Changing date, amount or merchant clears [계속 청구] (6.10 처리 흐름 6); the old check result goes stale too.
  // Fields the user changes are never overwritten by auto-read again (6.9.1).
  const set = (patch: Partial<UiReceipt>) => p.onChange(markManual(r, withOwnDupReset(r, patch)));
  const own = p.ownDup ? ownDupNotice(p.ownDup) : null;
  const ownKind = p.ownDup?.matches.some((m) => m.strength === "strong") ? "own_strong" : "own_weak";
  const albumRef = useRef<HTMLInputElement>(null);
  const scanRef = useRef<HTMLInputElement>(null);
  // Photos waiting for the scanner, one at a time ("camera": [영수증 스캔], "file": picked or dropped).
  const [queue, setQueue] = useState<ScanJob[]>([]);
  const [over, setOver] = useState(false);
  const [askDelete, setAskDelete] = useState(false);
  const [askFile, setAskFile] = useState<UiFile | null>(null);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const today = pacificDate(new Date());
  const problems = p.showErrors ? receiptProblems(r, today) : [];
  const errorOf = (field: string) => problems.find((x) => x.field === field)?.text;
  // 6.9.1 / I1: while the photos are read, the three fields are locked (at most 20 s) and "읽는 중…" is shown.
  const busy = isOcrBusy(r, !!p.ocrHint);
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

  /** ✕ on a thumbnail: the last attachment of a card with values clears the card too → ask first (I8). */
  const removeFile = (f: UiFile) => {
    if (r.files.length === 1 && hasValues(r)) setAskFile(f);
    else p.onRemoveFile(f);
  };
  const removeCard = () => {
    if (hasContent(r)) setAskDelete(true);
    else p.onRemove();
  };

  const fileErrors = r.files.map((f, i) => (f.status === "error" ? { key: f.key, text: `파일 ${i + 1}: ${f.error ?? "올리지 못했습니다."}` } : null)).filter(Boolean) as {
    key: string;
    text: string;
  }[];

  const dragHandle =
    p.count > 1 ? (
      <span
        className="drag-handle hide-phone"
        draggable
        title="끌어서 순서 바꾸기"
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
      aria-label={`영수증 ${n}`}
      title={`영수증 ${n}`}
      action={
        <div className="receipt-card-actions">
          {dragHandle}
          <Menu
            label={`영수증 ${n} 옵션`}
            items={[
              { label: "위로 옮기기", onSelect: () => p.onMove(-1), disabled: p.index === 0, key: "up" },
              { label: "아래로 옮기기", onSelect: () => p.onMove(1), disabled: p.index === p.count - 1, key: "down" },
              { separator: true, key: "sep" },
              { label: "이 영수증 삭제", onSelect: removeCard, danger: true, key: "delete" },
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
      {p.conflicts.map((k) => (
        <Notice key={k} tone="error" className="conflict-text">
          {CONFLICT_TEXT[k]}
        </Notice>
      ))}
      {own && (
        <Notice tone={own.ask ? "warn" : "info"} className={own.ask ? "own-dup-notice ask" : "own-dup-notice"} live>
          {own.lines.map((t) => (
            <p key={t}>{t}</p>
          ))}
          {own.ask && !r.duplicateAck && (
            <div className="row notice-actions">
              <Button onClick={() => p.onDropReceipt?.()}>이 영수증 삭제</Button>
              <Button onClick={() => set({ duplicateAck: { kind: ownKind, reason: "" } })}>계속 청구</Button>
            </div>
          )}
        </Notice>
      )}
      {r.duplicateAck && (
        <div className="reason-block">
          <Field label="계속 청구하는 이유 (10자 이상)" error={errorOf("duplicateAck")}>
            <textarea
              id={id("dupack")}
              rows={2}
              maxLength={LIMITS.reasonMaxLen}
              value={r.duplicateAck.reason}
              onChange={(e) => set({ duplicateAck: { ...r.duplicateAck!, reason: e.target.value } })}
              placeholder="예: 같은 영수증의 나머지 금액을 다른 부서에 청구합니다"
            />
          </Field>
          <Button variant="text" className="small-text" onClick={() => set({ duplicateAck: null })}>계속 청구 취소</Button>
        </div>
      )}
      {infoConflict && r.exceptionReason === null && !r.duplicateAck?.reason.trim() && (
        <Button onClick={() => set({ exceptionReason: "" })}>다른 영수증입니다</Button>
      )}
      {r.exceptionReason !== null && (
        <div className="reason-block">
          <Field label="다른 영수증인 이유 (10자 이상)" error={errorOf("exceptionReason")}>
            <textarea
              id={id("exception")}
              rows={2}
              maxLength={LIMITS.reasonMaxLen}
              value={r.exceptionReason}
              onChange={(e) => set({ exceptionReason: e.target.value })}
              placeholder="예: 같은 날 같은 가게에서 두 번 따로 결제했습니다"
            />
          </Field>
          <Button variant="text" className="small-text" onClick={() => set({ exceptionReason: null })}>예외 요청 취소</Button>
        </div>
      )}

      {p.ocrHint && canAddFile && (
        <p className="ocr-note">
          AI로 날짜·상호·금액을 추출합니다.{" "}
          <Button variant="text" className="small-text inline" onClick={() => setPrivacyOpen(true)}>자세히</Button>
        </p>
      )}
      <div
        id={id("files")}
        tabIndex={-1}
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
            <div key={f.key} className="file-thumb">
              <button type="button" className="thumb-open" onClick={() => p.onOpenFile(f)} disabled={f.status !== "done"} aria-label={`영수증 보기 ${i + 1}`}>
                {photo ? (
                  <GrayPreview src={f.previewUrl!} maxSide={192} label="영수증 (흑백 보관 미리 보기)" />
                ) : (
                  <span className="thumb-kind">
                    <Icon name="file" />
                    {f.contentType === "application/pdf" ? "PDF" : "사진"}
                  </span>
                )}
              </button>
              {f.status === "uploading" && <span className="thumb-status">올리는 중…</span>}
              {f.status === "error" && <span className="thumb-status error">오류</span>}
              <button type="button" className="thumb-remove" aria-label="사진 삭제" onClick={() => removeFile(f)}>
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
                if (f) setQueue((q) => [...q, { id: ++scanSeq, file: f, source: "camera" }]);
              }}
            />
            <button
              type="button"
              className="photo-tile"
              aria-label="영수증 스캔"
              onClick={() => {
                warmOcr(p.draftId, !!p.ocrHint);
                scanRef.current?.click();
              }}
            >
              <Icon name="camera" />
              <span>영수증<br />스캔</span>
            </button>
            <button
              type="button"
              className="photo-tile"
              aria-label="사진첩/파일에서 고르기"
              onClick={() => {
                warmOcr(p.draftId, !!p.ocrHint);
                albumRef.current?.click();
              }}
            >
              <Icon name="image" />
              <span>사진첩/파일에서<br />고르기</span>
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
          <Spinner /> 영수증을 읽는 중…
        </p>
      )}

      <div className="receipt-fields" aria-busy={busy || undefined}>
        <div className="date-amount">
          <Field label="영수증 날짜" error={errorOf("receiptDate")} hint={old ? "1년 넘은 영수증입니다." : undefined} required>
            <input id={id("date")} type="date" max={today} value={r.receiptDate} disabled={busy} onChange={(e) => set({ receiptDate: e.target.value })} />
          </Field>
          <div className="amount-block">
            <Field label="영수증 금액 ($)" error={errorOf("receiptAmount")} required>
              <input id={id("amount")} inputMode="decimal" placeholder="0.00" value={r.receiptAmount} disabled={busy} onChange={(e) => set({ receiptAmount: e.target.value })} />
            </Field>
            {!r.partial ? (
              <Button
                variant="text"
                className="small-text under-field"
                onClick={() => set({ partial: true, allocations: r.allocations.map((x) => ({ ...x, amount: x.amount || r.receiptAmount })) })}
              >
                일부만 청구
              </Button>
            ) : (
              <div className="inline-extra">
                {!showSplitLines && (
                  <Field label="청구할 금액 ($)" error={errorOf("allocations")} required>
                    <input id={id("amount-0")} inputMode="decimal" placeholder="0.00" value={r.allocations[0]?.amount ?? ""} onChange={(e) => setAlloc(0, { amount: e.target.value })} />
                  </Field>
                )}
                <Button variant="text" className="small-text under-field" onClick={() => set({ partial: false, partialReason: "" })}>
                  전액 청구로 되돌리기
                </Button>
              </div>
            )}
          </div>
        </div>
        {isPartial && (
          <Field label="영수증 금액보다 적게 청구하는 이유 (5자 이상)" error={errorOf("partialReason")} required>
            <input id={id("partial-reason")} maxLength={LIMITS.reasonMaxLen} value={r.partialReason} placeholder="예: 개인 구매분 제외" onChange={(e) => set({ partialReason: e.target.value })} />
          </Field>
        )}
        <div className="merchant-block">
          <Field label="상호" error={errorOf("merchant")} required={!r.noMerchant}>
            <input
              id={id("merchant")}
              value={r.noMerchant ? "" : r.merchant}
              disabled={busy || r.noMerchant}
              maxLength={LIMITS.merchantMaxLen}
              placeholder="예: Costco"
              onChange={(e) => set({ merchant: e.target.value })}
            />
          </Field>
          <label className="row no-merchant">
            <input type="checkbox" checked={r.noMerchant} disabled={busy} onChange={(e) => set({ noMerchant: e.target.checked })} />
            상호 없음
          </label>
        </div>

        <hr className="ui-divider" />

        {r.allocations.map((a, i) => {
          const bad = p.unavailableItems.has(a.itemCode);
          const many = r.allocations.length > 1;
          return (
            <div key={a.key} className={`alloc${bad ? " alloc-bad" : ""}${many ? " alloc-line" : ""}`}>
              <Field
                label={many ? `지출 항목 ${i + 1}` : "지출 항목"}
                error={bad ? "사용이 중지된 항목입니다. 다시 골라 주세요." : errorOf(`alloc.${i}.item`)}
                required
              >
                <select id={id(`item-${i}`)} value={a.itemCode} disabled={p.items.length === 0} onChange={(e) => setAlloc(i, { itemCode: e.target.value })}>
                  <option value="">{p.items.length === 0 ? "먼저 위쪽에서 부서를 고르세요" : "지출 항목을 고르세요"}</option>
                  {bad && <option value={a.itemCode}>{a.itemCode} (지금은 청구할 수 없음)</option>}
                  {p.items.map((it) => (
                    <option key={it.code} value={it.code}>{it.code} {it.name}</option>
                  ))}
                </select>
              </Field>
              <Field label="사용 내역" error={errorOf(`alloc.${i}.desc`)} required>
                <input id={id(`desc-${i}`)} maxLength={LIMITS.descriptionMaxLen} value={a.description} placeholder="예: VIP 집회 다과" onChange={(e) => setAlloc(i, { description: e.target.value })} />
              </Field>
              {showSplitLines && (
                <div className="alloc-amount-row">
                  <Field label="나눈 금액 ($)" required error={i === 0 ? errorOf("allocations") : undefined} className="grow">
                    <input id={id(`amount-${i}`)} inputMode="decimal" placeholder="0.00" value={a.amount} onChange={(e) => setAlloc(i, { amount: e.target.value })} />
                  </Field>
                  {many && (
                    <Button variant="text" className="small-text danger-text" onClick={() => set({ allocations: r.allocations.filter((_, j) => j !== i) })}>
                      줄 삭제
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
                항목 나누기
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
                  + 줄 추가
                </Button>
              )}
              <Button variant="text" className="small-text" onClick={() => set({ split: false, allocations: r.allocations.slice(0, 1) })}>
                나누기 취소
              </Button>
            </>
          )}
        </div>
        {!autoAllocation(r) && (
          <p className="receipt-claimed">
            이 영수증 청구 금액: <strong>{formatCents(claimed)}</strong>
          </p>
        )}
      </div>

      {job && (
        <Suspense fallback={<p role="status" className="muted">스캐너 준비 중…</p>}>
          <Scanner
            key={job.id}
            initialFile={job.file}
            source={job.source}
            maxPages={Math.max(1, room)}
            onDone={(files) => {
              if (files.length) p.onAddFiles(files.slice(0, Math.max(0, room)));
              nextJob();
            }}
            onClose={() => setQueue([])}
          />
        </Suspense>
      )}

      <Sheet
        open={askDelete}
        title={`영수증 ${n}을 삭제할까요?`}
        destructive
        confirmLabel="삭제"
        onCancel={() => setAskDelete(false)}
        onConfirm={() => {
          setAskDelete(false);
          p.onRemove();
        }}
        fallbackFocus={p.fallbackFocus}
      >
        <p>이 영수증의 사진과 입력한 내용이 지워집니다.</p>
      </Sheet>
      <Sheet
        open={!!askFile}
        title="마지막 사진을 지울까요?"
        destructive
        confirmLabel="삭제"
        onCancel={() => setAskFile(null)}
        onConfirm={() => {
          const f = askFile;
          setAskFile(null);
          if (f) p.onRemoveFile(f);
        }}
        fallbackFocus={() => document.getElementById(id("files"))}
      >
        <p>이 영수증에 입력한 날짜·상호·금액과 항목도 함께 지워집니다.</p>
      </Sheet>
      <Sheet open={privacyOpen} title="영수증 자동 읽기 안내" onCancel={() => setPrivacyOpen(false)}>
        <dl className="privacy-list">
          <dt>목적</dt>
          <dd>영수증의 날짜·상호·금액을 읽어 빈 칸에 채웁니다.</dd>
          <dt>처리 업체</dt>
          <dd>Google Cloud (Vertex AI)</dd>
          <dt>처리 지역</dt>
          <dd>미국</dd>
          <dt>보내는 것</dt>
          <dd>새로 올린 영수증 사진 (위치 등 촬영 정보는 빼고 보냅니다). PDF는 보내지 않습니다.</dd>
          <dt>저장하는 것</dt>
          <dd>읽은 값은 작성 중인 청구서에만 두고 함께 지웁니다. 기록·청구 문서·기기 임시 저장에는 남기지 않습니다. Google Cloud의 데이터 처리 약관에 따라 처리됩니다.</dd>
          <dt>직접 입력</dt>
          <dd>읽는 동안(최대 20초)을 빼고 언제든 직접 입력하거나 고칠 수 있습니다.</dd>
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
