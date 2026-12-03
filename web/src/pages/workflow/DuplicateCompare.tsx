// [나란히 비교] (design 8.2, 6.10, Q38): this claim's receipt (left) and the same claimant's earlier receipt (right),
// same size side by side (stacked on phones). "함께 확대" moves both images together; off = each pane on its own.
// Images come from getDuplicateComparison as 5-minute signed URLs (never stored or logged here).
import { useCallback, useEffect, useRef, useState, type UIEvent } from "react";
import { call } from "../../lib/api";
import { RejectDialog } from "./ClaimActions";
import { fmtDate, formatCents, type WorkflowClaim } from "./format";

interface CompareFile {
  fileId: string;
  url: string;
  contentType: string;
  pages: number;
}
interface Side {
  receiptId: string;
  receiptDate: string;
  merchant: string | null;
  receiptAmountCents: number;
  claimedCents: number;
  files: CompareFile[];
}
export type Comparison =
  | {
      available: true;
      strongRefCount: number;
      refIndex: number;
      current: Side & { claimNo: string; round: number };
      previous: Side & {
        claimNo: string;
        committeeName: string;
        departmentName: string;
        submittedAt: number | null;
        progress: "in_progress" | "rejected" | "check_pending" | "paid";
        claimedCentsAtRef: number | null;
      };
      expiresAt: number;
    }
  | { available: false; reason: string; strongRefCount: number };

const PROGRESS: Record<string, string> = { in_progress: "진행 중", rejected: "반려 후 수정 대기", check_pending: "수표 발송 대기", paid: "지급 완료" };

export const duplicateRejectReason = (prevClaimNo: string) => `같은 영수증의 중복 청구로 보입니다(이전 청구 ${prevClaimNo})`;

export function DuplicateCompare({
  claim,
  round,
  receiptId,
  canReject,
  onClose,
}: {
  claim: WorkflowClaim;
  round: number;
  receiptId: string;
  /** Only the current round's current-stage assignee (8.2 반려는 현재 단계 담당자만). */
  canReject: boolean;
  onClose: () => void;
}) {
  const [refIndex, setRefIndex] = useState(0);
  const [data, setData] = useState<Comparison | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [linked, setLinked] = useState(true);
  const [zoom, setZoom] = useState<[number, number]>([1, 1]);
  const [page, setPage] = useState<[number, number]>([0, 0]);
  const [rejecting, setRejecting] = useState(false);
  const panes = [useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)];
  const syncing = useRef(false);

  useEffect(() => {
    let alive = true;
    setData(null);
    setErr(null);
    setPage([0, 0]);
    call<Comparison>("getDuplicateComparison", { claimId: claim.id, round, receiptId, refIndex })
      .then((r) => alive && setData(r))
      .catch((e) => alive && setErr(e.message));
    return () => {
      alive = false;
    };
  }, [claim.id, round, receiptId, refIndex, reload]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !rejecting && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, rejecting]);

  const setZoomOf = (i: 0 | 1, f: (z: number) => number) =>
    setZoom((z) => (linked ? [f(z[i]), f(z[i])] : i === 0 ? [f(z[0]), z[1]] : [z[0], f(z[1])]));

  // 함께 확대: scrolling one pane moves the other by the same relative amount.
  const onScroll = useCallback(
    (i: 0 | 1) => (e: UIEvent<HTMLDivElement>) => {
      if (!linked || syncing.current) return;
      const src = e.currentTarget;
      const dst = panes[i === 0 ? 1 : 0].current;
      if (!dst) return;
      const rx = src.scrollWidth > src.clientWidth ? src.scrollLeft / (src.scrollWidth - src.clientWidth) : 0;
      const ry = src.scrollHeight > src.clientHeight ? src.scrollTop / (src.scrollHeight - src.clientHeight) : 0;
      syncing.current = true;
      dst.scrollLeft = rx * (dst.scrollWidth - dst.clientWidth);
      dst.scrollTop = ry * (dst.scrollHeight - dst.clientHeight);
      requestAnimationFrame(() => (syncing.current = false));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [linked],
  );

  const ok = data?.available ? data : null;
  const sides: [Side | null, Side | null] = [ok?.current ?? null, ok?.previous ?? null];

  return (
    <div className="wf-compare-back" role="dialog" aria-modal="true" aria-label="나란히 비교">
      <div className="wf-compare">
        <div className="row">
          <h2 style={{ margin: 0 }}>나란히 비교</h2>
          {ok && ok.strongRefCount > 1 && (
            <span className="row">
              <button className="btn ghost" disabled={refIndex === 0} onClick={() => setRefIndex((i) => i - 1)}>◀</button>
              <span>이전 청구 {refIndex + 1} / {ok.strongRefCount}</span>
              <button className="btn ghost" disabled={refIndex >= ok.strongRefCount - 1} onClick={() => setRefIndex((i) => i + 1)}>▶</button>
            </span>
          )}
          <span className="spacer" />
          <label className="row" style={{ fontWeight: 400 }}>
            <input type="checkbox" checked={linked} onChange={(e) => setLinked(e.target.checked)} />
            함께 확대
          </label>
          {ok && <button className="btn ghost" onClick={() => setReload((n) => n + 1)}>다시 불러오기</button>}
          <button className="btn" onClick={onClose}>닫기</button>
        </div>

        {err && <p className="error">{err}</p>}
        {!data && !err && <p className="muted">불러오는 중…</p>}
        {data && !data.available && <p className="card warn">이전 영수증을 더 이상 비교할 수 없습니다.</p>}

        {ok && (
          <>
            <div className="wf-compare-grid">
              {sides.map((s, i) => {
                const idx = i as 0 | 1;
                const f = s!.files[page[idx]];
                const title = idx === 0 ? `이 청구 ${ok.current.claimNo}` : `이전 청구 ${ok.previous.claimNo}`;
                return (
                  <section key={idx} className="wf-compare-side" aria-label={title}>
                    <div className="row">
                      <strong>{title}</strong>
                      <span className="spacer" />
                      {!linked && (
                        <>
                          <button className="btn ghost" onClick={() => setZoomOf(idx, (z) => Math.max(0.5, z - 0.25))}>－</button>
                          <span>{Math.round(zoom[idx] * 100)}%</span>
                          <button className="btn ghost" onClick={() => setZoomOf(idx, (z) => Math.min(4, z + 0.25))}>＋</button>
                        </>
                      )}
                    </div>
                    <div className="wf-compare-pane" ref={panes[idx]} onScroll={onScroll(idx)}>
                      {f && f.contentType === "application/pdf" ? (
                        <div style={{ padding: "2rem", textAlign: "center" }}>
                          <p>PDF 영수증입니다{f.pages > 1 ? ` (${f.pages}쪽)` : ""}.</p>
                          <a className="btn primary" href={f.url} target="_blank" rel="noreferrer noopener">PDF 열기</a>
                        </div>
                      ) : f ? (
                        <img src={f.url} alt={title} style={{ width: `${zoom[idx] * 100}%`, maxWidth: zoom[idx] === 1 ? "100%" : "none" }} />
                      ) : (
                        <p className="muted">사진이 없습니다.</p>
                      )}
                    </div>
                    {s!.files.length > 1 && (
                      <div className="row">
                        <button className="btn ghost" disabled={page[idx] === 0} onClick={() => setPage((p) => (idx === 0 ? [p[0] - 1, p[1]] : [p[0], p[1] - 1]))}>◀ 이전 장</button>
                        <span>{page[idx] + 1} / {s!.files.length}</span>
                        <button
                          className="btn ghost"
                          disabled={page[idx] >= s!.files.length - 1}
                          onClick={() => setPage((p) => (idx === 0 ? [p[0] + 1, p[1]] : [p[0], p[1] + 1]))}
                        >
                          다음 장 ▶
                        </button>
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
            {linked && (
              <div className="row" style={{ justifyContent: "center" }}>
                <button className="btn ghost" onClick={() => setZoomOf(0, (z) => Math.max(0.5, z - 0.25))}>－</button>
                <span>{Math.round(zoom[0] * 100)}%</span>
                <button className="btn ghost" onClick={() => setZoomOf(0, (z) => Math.min(4, z + 0.25))}>＋</button>
              </div>
            )}

            <div className="ui-table-scroll">
            <table className="wf-compare-info">
              <thead>
                <tr>
                  <th />
                  <th>이 청구</th>
                  <th>이전 청구</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th>청구 번호</th>
                  <td>{ok.current.claimNo}</td>
                  <td>{ok.previous.claimNo}</td>
                </tr>
                <tr>
                  <th>영수증 날짜</th>
                  <td>{ok.current.receiptDate}</td>
                  <td>{ok.previous.receiptDate}</td>
                </tr>
                <tr>
                  <th>상호</th>
                  <td>{ok.current.merchant ?? "상호 없음"}</td>
                  <td>{ok.previous.merchant ?? "상호 없음"}</td>
                </tr>
                <tr>
                  <th>영수증 금액(총액)</th>
                  <td>{formatCents(ok.current.receiptAmountCents)}</td>
                  <td>{formatCents(ok.previous.receiptAmountCents)}</td>
                </tr>
                <tr>
                  <th>이 영수증으로 청구한 금액</th>
                  <td>{formatCents(ok.current.claimedCents)}</td>
                  <td>
                    {ok.previous.claimedCentsAtRef !== null
                      ? `제출 당시 ${formatCents(ok.previous.claimedCentsAtRef)} → 지금 ${formatCents(ok.previous.claimedCents)}`
                      : formatCents(ok.previous.claimedCents)}
                  </td>
                </tr>
                <tr>
                  <th>위원회·부서</th>
                  <td>{claim.committeeName} / {claim.departmentName}</td>
                  <td>{ok.previous.committeeName} / {ok.previous.departmentName}</td>
                </tr>
                <tr>
                  <th>제출일</th>
                  <td>{fmtDate(claim.firstSubmittedAt ?? claim.submittedAt)}</td>
                  <td>{ok.previous.submittedAt ? fmtDate(ok.previous.submittedAt) : ""}</td>
                </tr>
                <tr>
                  <th>진행 상태</th>
                  <td />
                  <td>{PROGRESS[ok.previous.progress] ?? ""}</td>
                </tr>
              </tbody>
            </table>
            </div>
            <p className="muted" style={{ margin: 0 }}>
              일부만 청구한 영수증이면 두 청구의 청구 금액을 함께 보고 나머지 금액 청구인지 판단해 주세요.
            </p>
            {canReject && (
              <div className="row">
                <span className="spacer" />
                <button className="btn danger" onClick={() => setRejecting(true)}>반려</button>
              </div>
            )}
          </>
        )}
      </div>
      {rejecting && ok && (
        <RejectDialog claim={claim} initialReason={duplicateRejectReason(ok.previous.claimNo)} onClose={() => setRejecting(false)} />
      )}
    </div>
  );
}
