// Review screen (design.md 8.1 step 7): the check payee and where it goes, shown large, then submit.
// Cards that used auto-read values show their photo thumbnails next to the values (6.9.1 제출 전 막기); cards with
// an own-claim notice show it with the [계속 청구] reason (6.10). Dates are shown as "2026년 3월 4일".
import { formatCents, parseDollarsToCents } from "@shared/money";
import type { PubCommittee } from "../lib/codes";
import { allocationAmounts, claimedCents, ownDupNotice, totalCents, type OwnCheckResult, type UiForm } from "../lib/formModel";
import { cardsNeedingConfirm, hadAutoValues, isMixedCard, koreanDateText, readablePhotos } from "../lib/ocrState";

interface Props {
  /** Current 6.10 own-claim results per card (from the form screen). */
  ownDup?: Record<string, OwnCheckResult | null>;
  form: UiForm;
  codes: PubCommittee[];
  busy: boolean;
  submitLabel: string;
  onBack: () => void;
  onSubmit: () => void;
  error: string | null;
}

export function ReviewPanel({ form, codes, busy, submitLabel, onBack, onSubmit, error, ownDup }: Props) {
  const toConfirm = cardsNeedingConfirm(form);
  const committee = codes.find((c) => c.code === form.committeeCode);
  const dept = committee?.departments.find((d) => d.code === form.departmentCode);
  const itemName = (code: string) => dept?.items.find((i) => i.code === code)?.name ?? "";
  const payeeName = form.payeeOn ? form.payee.nameEn : form.claimant.nameEn;
  const a = form.payeeOn ? form.payee.address : form.claimant.address;
  const where =
    form.claimant.delivery === "pickup"
      ? "교회에서 받기"
      : `우편: ${a.line1}${a.line2 ? ", " + a.line2 : ""}, ${a.city}, ${a.state.toUpperCase()} ${a.zip}`;
  return (
    <div className="stack has-action-bar">
      <section className="card payee-confirm">
        <div className="muted">수표 수취인</div>
        <div className="big-line">{payeeName}</div>
        <div className="muted">보낼 곳</div>
        <div className="big-line">{where}</div>
      </section>
      <section className="card stack">
        <div>
          <strong>{committee?.name}</strong> · {dept?.name}
        </div>
        {form.receipts.map((r, i) => {
          const own = ownDup?.[r.receiptId] ? ownDupNotice(ownDup[r.receiptId]!) : null;
          const auto = hadAutoValues(r);
          const photos = auto ? readablePhotos(r).filter((f) => f.previewUrl) : [];
          return (
          <div key={r.receiptId} className="review-receipt">
            {auto && (
              <div className="review-ocr" aria-label={`영수증 ${i + 1} 사진과 값`}>
                <div className="review-ocr-photos">
                  {photos.map((f, j) => (
                    <img key={f.key} src={f.previewUrl} alt={`영수증 ${i + 1} 사진 ${j + 1}`} />
                  ))}
                </div>
                <div>
                  <div className="muted">자동 입력을 사진과 확인한 값{isMixedCard(r) ? " (새 사진에서 읽은 값)" : ""}</div>
                  <div>금액 {formatCents(parseDollarsToCents(r.receiptAmount) ?? 0)}</div>
                  <div>날짜 {koreanDateText(r.receiptDate)}</div>
                  <div>상호 {r.noMerchant ? "[상호 없음]" : r.merchant}</div>
                </div>
              </div>
            )}
            <div className="row">
              <strong>영수증 {i + 1}</strong>
              <span className="muted">{koreanDateText(r.receiptDate)}</span>
              <span>{r.noMerchant ? "[상호 없음]" : r.merchant}</span>
              <span className="spacer" />
              <span className="muted">영수증 {formatCents(parseDollarsToCents(r.receiptAmount) ?? 0)}</span>
            </div>
            <ul className="review-allocs">
              {r.allocations.map((al, j) => (
                <li key={al.key}>
                  {al.itemCode} {itemName(al.itemCode)} — {al.description} <strong>{formatCents(allocationAmounts(r)[j] ?? 0)}</strong>
                </li>
              ))}
            </ul>
            <div className="muted">
              파일 {r.files.length}개 · 청구 {formatCents(claimedCents(r))}
              {claimedCents(r) < (parseDollarsToCents(r.receiptAmount) ?? 0) && ` (일부만 청구: ${r.partialReason})`}
              {r.exceptionReason && ` · 다른 영수증 예외 요청: ${r.exceptionReason}`}
            </div>
            {own && (
              <div className="own-dup-notice muted">
                {own.lines.map((t) => (
                  <p key={t} style={{ margin: "0.2rem 0" }}>{t}</p>
                ))}
              </div>
            )}
            {r.duplicateAck?.reason.trim() && (
              <div className="muted">[계속 청구] 이유: {r.duplicateAck.reason}</div>
            )}
          </div>
          );
        })}
        <div className="row">
          <span>청구인</span>
          <strong>
            {form.claimant.nameKo} ({form.claimant.nameEn})
          </strong>
          <span className="spacer" />
          <span>
            합계 <strong className="total-big">{formatCents(totalCents(form))}</strong>
          </span>
        </div>
      </section>
      {toConfirm.length > 0 && (
        <div className="card warn" role="alert">
          확인이 필요한 영수증 {toConfirm.length}개 · [고치기]를 눌러 표시된 카드에서 [사진과 확인했습니다]를 눌러 주세요.
        </div>
      )}
      {error && <div className="card error">{error}</div>}
      <div className="action-bar">
        <button className="btn" onClick={onBack} disabled={busy}>
          고치기
        </button>
        <button className="btn primary big" onClick={onSubmit} disabled={busy || toConfirm.length > 0}>
          {busy ? "제출하는 중…" : submitLabel}
        </button>
      </div>
    </div>
  );
}
