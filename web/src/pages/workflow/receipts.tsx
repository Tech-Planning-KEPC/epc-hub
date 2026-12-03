// Receipt cards with images (design 8.2 청구서 상세): URLs come from getReceiptUrl (5-minute signed URLs,
// a fresh one each time a receipt is opened large), thumbnail → zoomable viewer with next/previous.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Claim, ReceiptEntry } from "@shared/types";
import { call } from "../../lib/api";
import { fmtDate, formatCents, isOldReceipt } from "./format";

export interface ReceiptUrl {
  url: string;
  contentType: string;
  fileName: string;
  pages: number;
  expiresAt: number;
}

export function fetchReceiptUrl(claimId: string, round: number, fileId: string) {
  return call<ReceiptUrl>("getReceiptUrl", { claimId, round, fileId });
}

/** Loads URLs for a set of files (one call per file, in parallel). */
export function useReceiptUrls(claimId: string, round: number, fileIds: string[]) {
  const [urls, setUrls] = useState<Record<string, ReceiptUrl | "error">>({});
  const key = fileIds.join(",");
  useEffect(() => {
    let alive = true;
    setUrls({});
    for (const f of fileIds) {
      fetchReceiptUrl(claimId, round, f)
        .then((u) => alive && setUrls((m) => ({ ...m, [f]: u })))
        .catch(() => alive && setUrls((m) => ({ ...m, [f]: "error" })));
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [claimId, round, key]);
  return urls;
}

const isPdf = (u: ReceiptUrl) => u.contentType === "application/pdf";

export function ReceiptCards({
  claimId,
  round,
  entries,
  warnings,
  onCompare,
  txn,
}: {
  claimId: string;
  round: number;
  entries: ReceiptEntry[];
  warnings?: Claim["duplicateWarnings"];
  /** 1.17 ② 보조 판정 display per receipt (finance only; the caller passes nothing for other roles). */
  txn?: Record<string, { sameReceipt: boolean; lowPassed: boolean }>;
  /** [나란히 비교] for receipts with an own STRONG match (8.2); absent where comparison does not apply. */
  onCompare?: (receiptId: string) => void;
}) {
  const allFiles = useMemo(() => entries.flatMap((e) => e.fileIds ?? []), [entries]);
  const urls = useReceiptUrls(claimId, round, allFiles);
  const [open, setOpen] = useState<number | null>(null);

  return (
    <div>
      {/* Gallery (8.3.4 ⑫): every picture in one horizontal strip; tap to open the large viewer. */}
      {allFiles.length > 0 && (
        <div className="wf-gallery" role="list" aria-label="영수증 사진">
          {entries.flatMap((e, i) =>
            (e.fileIds ?? []).map((f, k) => {
              const u = urls[f];
              const idx = allFiles.indexOf(f);
              const caption = `영수증 ${i + 1}${(e.fileIds ?? []).length > 1 ? ` (${k + 1})` : ""}`;
              let thumb;
              if (!u) thumb = <div className="wf-thumb muted">…</div>;
              else if (u === "error") thumb = <div className="wf-thumb error">열 수 없음</div>;
              else if (isPdf(u))
                thumb = (
                  <button type="button" className="wf-thumb" onClick={() => setOpen(idx)} title={u.fileName}>
                    PDF{u.pages > 1 ? ` ${u.pages}쪽` : ""}
                  </button>
                );
              else
                thumb = (
                  <button type="button" className="wf-thumb" onClick={() => setOpen(idx)} title="크게 보기">
                    <img src={u.url} alt={`영수증 ${i + 1}`} />
                  </button>
                );
              return (
                <div key={f} className="wf-gallery-item" role="listitem">
                  {thumb}
                  <span className="wf-gallery-caption">{caption}</span>
                </div>
              );
            }),
          )}
        </div>
      )}
      {entries.map((e, i) => {
        const w = (warnings ?? []).filter((x) => x.receiptId === e.receiptId);
        return (
          <div className="wf-receipt" key={e.receiptId}>
            <div className="row">
              <strong>영수증 {i + 1}</strong>
              <span>{e.receiptDate}</span>
              <span>{e.noMerchant || !e.merchant ? "상호 없음" : e.merchant}</span>
              <span className="spacer" />
              <span className="muted">영수증 금액 {formatCents(e.receiptAmountCents)}</span>
            </div>
            <div className="row" style={{ marginTop: 4 }}>
              {e.partialReason && <span className="badge warn">일부만 청구: {e.partialReason}</span>}
              {(e.noMerchant || !e.merchant) && <span className="badge warn">상호 없음: 날짜·금액만 일치하는 약한 근거</span>}
              {e.duplicateException && <span className="badge danger">중복 예외 요청: {e.duplicateException.reason}</span>}
              {w
                .filter((x) => x.kind === "override" && !e.duplicateException)
                .map((x, k) => (
                  <span key={k} className="badge danger">중복 예외 요청: {x.reason}</span>
                ))}
              {isOldReceipt(e.receiptDate) && <span className="badge warn">오래된 영수증 (1년 넘음)</span>}
              {txn?.[e.receiptId]?.sameReceipt && <span className="badge warn">같은 영수증으로 보임</span>}
            </div>
            {txn?.[e.receiptId]?.lowPassed && <div className="muted">같은 날·같은 금액·같은 상호, 다른 결제로 판단</div>}
            {w
              .filter((x) => x.kind === "own_strong" || x.kind === "own_weak")
              .map((x, k) => (
                <div key={`own${k}`} className="wf-own-dup">
                  <strong>본인 중복 의심</strong>{" "}
                  {x.kind === "own_strong"
                    ? "같은 청구자의 이전 청구와 날짜·상호·금액이 같습니다."
                    : "본인 청구와 날짜·금액이 같음(상호 없음)."}
                  {x.prevClaimNo && ` 이전 청구 ${x.prevClaimNo}${x.prevSubmittedAt ? `(${fmtDate(x.prevSubmittedAt)} 제출)` : ""}.`}
                  {x.reason && <> 신청자가 계속을 고른 이유: {x.reason}</>}
                  {x.kind === "own_strong" && onCompare && (
                    <button className="btn" style={{ marginLeft: 8 }} onClick={() => onCompare(e.receiptId)}>나란히 비교</button>
                  )}
                  {x.kind === "own_weak" && <span className="muted"> 사진 비교는 재정부 비교 화면에서 합니다.</span>}
                </div>
              ))}
            <div className="ui-table-scroll">
            <table className="wf-alloc">
              <tbody>
                {e.allocations.map((a, k) => (
                  <tr key={k}>
                    <td style={{ whiteSpace: "nowrap" }}>{a.itemCode} {a.itemName}</td>
                    <td>{a.description}</td>
                    <td className="num">{formatCents(a.amountCents)}</td>
                  </tr>
                ))}
                <tr>
                  <td colSpan={2}><strong>청구 금액</strong></td>
                  <td className="num"><strong>{formatCents(e.claimedCents)}</strong></td>
                </tr>
              </tbody>
            </table>
            </div>
          </div>
        );
      })}
      {open !== null && (
        <Lightbox claimId={claimId} round={round} fileIds={allFiles} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}

/** Large viewer: zoom in/out, previous/next. Fetches a fresh short-lived URL for each file shown. */
function Lightbox({
  claimId,
  round,
  fileIds,
  index,
  onIndex,
  onClose,
}: {
  claimId: string;
  round: number;
  fileIds: string[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
}) {
  const [u, setU] = useState<ReceiptUrl | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  useEffect(() => {
    let alive = true;
    setU(null);
    setErr(null);
    setZoom(1);
    fetchReceiptUrl(claimId, round, fileIds[index])
      .then((x) => alive && setU(x))
      .catch((e) => alive && setErr(e.message));
    return () => {
      alive = false;
    };
  }, [claimId, round, fileIds, index]);
  const prev = useCallback(() => index > 0 && onIndex(index - 1), [index, onIndex]);
  const next = useCallback(() => index < fileIds.length - 1 && onIndex(index + 1), [index, fileIds.length, onIndex]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft") prev();
      if (e.key === "ArrowRight") next();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, prev, next]);

  return (
    <div className="wf-lightbox" role="dialog" aria-modal="true">
      <div className="bar">
        <button className="btn" onClick={prev} disabled={index === 0}>◀ 이전</button>
        <span>{index + 1} / {fileIds.length}</span>
        <button className="btn" onClick={next} disabled={index === fileIds.length - 1}>다음 ▶</button>
        <span className="spacer" />
        <button className="btn" onClick={() => setZoom((z) => Math.max(0.5, z - 0.25))}>－</button>
        <span>{Math.round(zoom * 100)}%</span>
        <button className="btn" onClick={() => setZoom((z) => Math.min(4, z + 0.25))}>＋</button>
        <button className="btn" onClick={onClose}>닫기</button>
      </div>
      <div className="stage" onClick={(e) => e.target === e.currentTarget && onClose()}>
        {err && <p style={{ color: "#fff" }}>{err}</p>}
        {!u && !err && <p style={{ color: "#fff" }}>불러오는 중…</p>}
        {u && u.contentType === "application/pdf" && (
          <div style={{ color: "#fff", padding: "2rem", textAlign: "center" }}>
            <p>PDF 영수증입니다.</p>
            <a className="btn primary" href={u.url} target="_blank" rel="noreferrer noopener">PDF 열기</a>
          </div>
        )}
        {u && u.contentType !== "application/pdf" && (
          <img src={u.url} alt="영수증" style={{ width: `${zoom * 100}%`, maxWidth: zoom === 1 ? "100%" : "none" }} />
        )}
      </div>
    </div>
  );
}
