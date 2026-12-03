// /finance/claims/:claimId/duplicates — finance-only duplicate comparison (design 6.8, 8.2).
// Per receipt of the current round: own photos next to the receipts with the same date and amount (all pages
// must be opened before [중복 아님 확인] is enabled), similar images and near-info candidates.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { formatCents } from "@shared/money";
import { PATHS } from "@shared/urls";
import { StaffLayout } from "../../components/StaffLayout";
import { call, ApiError } from "../../lib/api";
import { useSession } from "../../lib/session";
import { useClaim } from "../workflow/useClaims";
import { OwnDuplicateComparisons } from "../workflow/OwnDuplicateComparisons";
import { REASON_TEXT, SCAN_TEXT, STATUS_TEXT, TXN_TEXT, type CandidateView, type MemberPage, type Overview, type ReceiptReview } from "./types";
import "./duplicates.css";
import { PageTitle } from "../../ui";

const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" }) : "");
const errMsg = (e: unknown) => (e instanceof ApiError ? e.message : "오류가 발생했습니다. 잠시 뒤 다시 시도해 주세요.");

function Thumb({ src, alt, onZoom }: { src: string | null; alt: string; onZoom: (s: string) => void }) {
  if (!src) return <div className="dup-noimg">미리보기 준비 중</div>;
  return <img src={src} alt={alt} loading="lazy" onClick={() => onZoom(src)} />;
}

function Candidate({ c, onZoom, extra }: { c: CandidateView; onZoom: (s: string) => void; extra?: ReactNode }) {
  return (
    <div className="dup-cand">
      <Thumb src={c.thumb} alt={`${c.claimNo} 영수증`} onZoom={onZoom} />
      <div className="meta">
        <span>
          <strong>{c.sameClaim ? "이 청구의 다른 영수증" : c.claimNo || "다른 청구"}</strong>{" "}
          {c.claimStatus && <span className="badge">{STATUS_TEXT[c.claimStatus] ?? c.claimStatus}</span>}
        </span>
        <span>날짜: {c.receiptDate}</span>
        <span>상호: {c.merchant ?? <em>상호 없음</em>}</span>
        <span>금액: {formatCents(c.receiptAmountCents)}</span>
        {c.exception && <span className="badge warn">중복 예외 요청</span>}
        {c.newAfterConfirmation && <span className="badge danger">확인 뒤 새 후보</span>}
        {extra}
        {!c.sameClaim && c.claimId && (
          <Link to={PATHS.approverClaim(c.claimId)} target="_blank" rel="noreferrer">
            청구서 열기
          </Link>
        )}
      </div>
    </div>
  );
}

interface PagerState {
  loading: boolean;
  members: CandidateView[];
  page: MemberPage | null;
  notice: string | null;
  error: string | null;
}
const EMPTY: PagerState = { loading: false, members: [], page: null, notice: null, error: null };

function ReceiptSection({ claimId, r, onZoom, onChanged }: { claimId: string; r: ReceiptReview; onZoom: (s: string) => void; onChanged: () => void }) {
  const [p, setP] = useState<PagerState>(EMPTY);
  const [memo, setMemo] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(
    async (cursor?: string) => {
      setP((s) => ({ ...s, loading: true, error: null }));
      try {
        const page = await call<MemberPage>("getDuplicateCandidates", { claimId, receiptId: r.receiptId, cursor });
        setP((s) => ({
          loading: false,
          page,
          members: page.restarted || !cursor ? page.members : [...s.members, ...page.members],
          notice: page.restarted ? "후보가 바뀌었습니다. 첫 페이지부터 다시 보여 드립니다." : null,
          error: null,
        }));
      } catch (e) {
        setP((s) => ({ ...s, loading: false, error: errMsg(e) }));
      }
    },
    [claimId, r.receiptId],
  );

  // Exception receipts need the full member list before confirming: open the first page right away. A card passed
  // as "낮음" (1.17) is checked against the same list in the normal approval screen, so it opens too.
  const lowPassed = !!r.txnMatch?.lowPassed;
  useEffect(() => {
    setP(EMPTY);
    if (r.exceptionReason || lowPassed) void load();
  }, [r.exceptionReason, lowPassed, r.version, load]);

  async function confirm() {
    if (!p.page?.snapshot) return;
    setBusy(true);
    setMsg(null);
    try {
      await call("confirmNotDuplicate", { claimId, snapshot: p.page.snapshot, memo: memo.trim() || undefined });
      setMsg("확인을 기록했습니다.");
      setMemo("");
      onChanged();
    } catch (e) {
      setMsg(errMsg(e));
      if (e instanceof ApiError && e.reason === "candidates_changed") {
        setP(EMPTY);
        onChanged();
      }
    } finally {
      setBusy(false);
    }
  }

  const allSeen = !!p.page?.snapshot;
  return (
    <section className="card stack" aria-labelledby={`rc-${r.receiptId}`}>
      <h2 id={`rc-${r.receiptId}`} style={{ margin: 0 }}>
        영수증 {r.index}{" "}
        {r.exceptionReason && <span className="badge warn">중복 예외 요청</span>}{" "}
        {r.noMerchant && <span className="badge">상호 없음</span>}{" "}
        {r.txnMatch?.sameReceipt && <span className="badge warn">{TXN_TEXT.sameReceipt}</span>}
      </h2>
      {lowPassed && <p className="muted" style={{ margin: 0 }}>{TXN_TEXT.lowPassed}</p>}
      <div className="dup-compare">
        <div className="dup-own stack">
          <div className="dup-thumbs">
            {r.files.flatMap((f) =>
              (f.thumbs.length ? f.thumbs : [null]).map((t, i) => <Thumb key={`${f.fileId}-${i}`} src={t} alt={`${f.fileName} ${i + 1}쪽`} onZoom={onZoom} />),
            )}
          </div>
          <div>
            <div>날짜: <span className="dup-field-match">{r.receiptDate}</span></div>
            <div>상호: <span className="dup-field-match">{r.merchant ?? "상호 없음"}</span></div>
            <div>영수증 금액: <span className="dup-field-match">{formatCents(r.receiptAmountCents)}</span></div>
            {r.claimedCents !== r.receiptAmountCents && <div className="muted">청구 금액: {formatCents(r.claimedCents)} (일부만 청구)</div>}
          </div>
          <p className="muted" style={{ margin: 0 }}>사진 속 날짜·상호·총액이 입력값과 같은지 확인해 주세요.</p>
          {r.exceptionReason && (
            <div className="card">
              <strong>청구자 이유</strong>
              <div>{r.exceptionReason}</div>
              {r.noMerchant && <div className="muted">상호 없음: 날짜·금액만 일치하는 약한 근거입니다.</div>}
            </div>
          )}
        </div>

        <div className="stack">
          <h3 style={{ margin: 0 }}>같은 날짜·금액 영수증 ({r.memberCount}건)</h3>
          {!p.page && !p.loading && (
            <button className="btn" onClick={() => void load()}>
              목록 열기
            </button>
          )}
          {p.notice && <div className="warn">{p.notice}</div>}
          {p.error && <div className="error">{p.error}</div>}
          {p.page && p.members.length === 0 && <div className="muted">같은 날짜·금액의 다른 영수증이 없습니다.</div>}
          {p.members.length > 0 && (
            <div className="dup-cands">
              {p.members.map((c) => (
                <Candidate key={`${c.claimId}_${c.receiptId}`} c={c} onZoom={onZoom} />
              ))}
            </div>
          )}
          {p.page && (
            <div className="row">
              <span className="muted">
                {p.page.pageNo} / {p.page.totalPages} 페이지 확인
              </span>
              {p.page.nextCursor && (
                <button className="btn" disabled={p.loading} onClick={() => void load(p.page!.nextCursor!)}>
                  다음 페이지 보기
                </button>
              )}
              {allSeen && <span className="ok">모든 페이지를 확인했습니다.</span>}
            </div>
          )}
          {p.loading && <div className="muted">불러오는 중…</div>}

          {r.exceptionReason && (
            <div className="card stack">
              {r.confirmation?.status === "valid" && (
                <div className="ok">
                  중복 아님 확인됨 · {r.confirmation.byName ?? r.confirmation.byAccount} · {when(r.confirmation.at)}
                  {r.confirmation.memo ? ` · ${r.confirmation.memo}` : ""}
                </div>
              )}
              {r.confirmation?.status === "stale" && <div className="warn">확인 뒤 후보나 증빙이 바뀌었습니다. 다시 확인해 주세요.</div>}
              {r.confirmation?.status !== "valid" && (
                <>
                  <div className="field">
                    <label htmlFor={`memo-${r.receiptId}`}>메모 (선택, 예: 거래 번호 대조 결과)</label>
                    <input id={`memo-${r.receiptId}`} value={memo} maxLength={200} onChange={(e) => setMemo(e.target.value)} />
                  </div>
                  <button className="btn primary" disabled={!allSeen || busy} onClick={() => void confirm()}>
                    중복 아님 확인
                  </button>
                  {!allSeen && <span className="muted">같은 날짜·금액 영수증의 모든 페이지를 연 뒤에 누를 수 있습니다.</span>}
                  <span className="muted">중복이라고 판단되면 청구서 화면에서 반려해 주세요.</span>
                </>
              )}
              {msg && <div>{msg}</div>}
            </div>
          )}

          <h3 style={{ margin: "0.5rem 0 0" }}>비슷한 사진 ({r.imageCandidates.length}건)</h3>
          {r.imageCandidates.length === 0 ? (
            <div className="muted">비슷한 사진이 없습니다.</div>
          ) : (
            <div className="dup-cands">
              {r.imageCandidates.map((c) => (
                <Candidate
                  key={`${c.claimId}_${c.receiptId}_${c.ownFileId}_${c.ownPage}`}
                  c={c}
                  onZoom={onZoom}
                  extra={<span className="muted">사진 차이: {c.distance} (작을수록 비슷함)</span>}
                />
              ))}
            </div>
          )}

          <h3 style={{ margin: "0.5rem 0 0" }}>정보가 조금 다른 영수증 ({r.nearCandidates.length}건)</h3>
          {r.nearCandidates.length === 0 ? (
            <div className="muted">해당하는 영수증이 없습니다.</div>
          ) : (
            <div className="dup-cands">
              {r.nearCandidates.map((c) => (
                <Candidate
                  key={`${c.claimId}_${c.receiptId}`}
                  c={c}
                  onZoom={onZoom}
                  extra={<span className="muted">{(c.reasons ?? []).map((x) => REASON_TEXT[x] ?? x).join(", ")}</span>}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function ScanPanel({ ov, onChanged }: { ov: Overview; onChanged: () => void }) {
  const [memo, setMemo] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const s = ov.scan;
  const cls = s.status === "done" ? "ok" : s.status === "pending" ? "" : "warn";
  async function ack() {
    setBusy(true);
    setMsg(null);
    try {
      await call("acknowledgeScanResult", { claimId: ov.claim.claimId, round: ov.claim.round, memo: memo.trim() });
      setMemo("");
      onChanged();
    } catch (e) {
      setMsg(errMsg(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="card stack">
      <div className="row">
        <strong>참고 후보 계산</strong>
        <span className={`badge ${cls}`}>{SCAN_TEXT[s.status]}</span>
        {s.at && <span className="muted">{when(s.at)}</span>}
      </div>
      {s.status === "pending" && <div className="muted">사진 지문을 계산하고 있습니다. 잠시 뒤 새로 고침해 주세요.</div>}
      {s.detail && s.status === "partial" && (
        <div className="muted">
          사진 {s.detail.pagesTotal}쪽 중 {s.detail.pagesFingerprinted}쪽 비교
          {s.detail.chunksTruncated > 0 && `, 읽기 한도를 넘어 일부만 읽은 색인 ${s.detail.chunksTruncated}개`}
          {` (읽은 기존 영수증 쪽 ${s.detail.membersRead}개)`}
        </div>
      )}
      {(s.status === "partial" || s.status === "failed") &&
        (s.ack ? (
          <div className="ok">
            결과 확인됨 · {s.ack.byName ?? ""} · {when(s.ack.at)} · {s.ack.memo}
          </div>
        ) : (
          <>
            <div className="warn">
              {s.status === "failed" ? "후보 계산이 3번 모두 실패했습니다." : "후보 계산이 일부만 끝났습니다."} 사진을 직접 대조한 뒤 결과 확인을 남겨야 승인할 수 있습니다.
            </div>
            <div className="field">
              <label htmlFor="scan-memo">확인 메모 (10자 이상)</label>
              <textarea id="scan-memo" rows={2} value={memo} maxLength={200} onChange={(e) => setMemo(e.target.value)} />
            </div>
            <button className="btn" disabled={busy || memo.trim().length < 10} onClick={() => void ack()}>
              후보 계산 결과 확인
            </button>
          </>
        ))}
      {msg && <div className="error">{msg}</div>}
    </div>
  );
}

export default function DuplicatesPage() {
  const { claimId = "" } = useParams();
  const { account } = useSession();
  const { claim, state } = useClaim(account?.accountType === "finance" ? claimId : undefined);
  const [ov, setOv] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setOv(await call<Overview>("getDuplicateCandidates", { claimId }));
      setError(null);
    } catch (e) {
      setError(errMsg(e));
    }
  }, [claimId]);
  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <StaffLayout allow={["finance"]}>
      <main className="page stack">
        <div className="row">
          <Link to={PATHS.approverClaim(claimId)} className="btn ghost">
            ← 청구서로
          </Link>
          <span className="spacer" />
          <button className="btn" onClick={() => void reload()}>
            새로 고침
          </button>
        </div>
        <PageTitle>중복 영수증 비교</PageTitle>
        {error && <div className="error">{error}</div>}
        {!ov && !error && <div className="muted">불러오는 중…</div>}
        {ov && (
          <>
            <div className="card row">
              <strong>{ov.claim.claimNo}</strong>
              <span className="badge">{STATUS_TEXT[ov.claim.status] ?? ov.claim.status}</span>
              {ov.claim.round > 1 && <span className="badge">재제출 ({ov.claim.round}회차)</span>}
              <span>
                {ov.claim.committeeName} / {ov.claim.departmentName}
              </span>
              <span className="spacer" />
              <span>합계 {formatCents(ov.claim.totalCents)}</span>
            </div>
            {state === "ok" && claim?.id === claimId && claim.round === ov.claim.round && (
              <OwnDuplicateComparisons key={`${claim.id}:${claim.round}`} claim={claim} />
            )}
            <ScanPanel ov={ov} onChanged={() => void reload()} />
            {ov.receipts.map((r) => (
              <ReceiptSection key={r.receiptId} claimId={claimId} r={r} onZoom={setZoom} onChanged={() => void reload()} />
            ))}
          </>
        )}
        {zoom && (
          <div className="dup-zoom" role="dialog" aria-label="크게 보기" onClick={() => setZoom(null)}>
            <img src={zoom} alt="영수증 크게 보기" />
          </div>
        )}
      </main>
    </StaffLayout>
  );
}
