// Review screen (design.md 8.1 step 7): the check payee and where it goes, shown large, then submit.
import { formatCents, parseDollarsToCents } from "@shared/money";
import type { PubCommittee } from "../lib/codes";
import { allocationAmounts, claimedCents, totalCents, type UiForm } from "../lib/formModel";

interface Props {
  form: UiForm;
  codes: PubCommittee[];
  busy: boolean;
  submitLabel: string;
  onBack: () => void;
  onSubmit: () => void;
  error: string | null;
}

export function ReviewPanel({ form, codes, busy, submitLabel, onBack, onSubmit, error }: Props) {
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
        {form.receipts.map((r, i) => (
          <div key={r.receiptId} className="review-receipt">
            <div className="row">
              <strong>영수증 {i + 1}</strong>
              <span className="muted">{r.receiptDate}</span>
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
          </div>
        ))}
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
      {error && <div className="card error">{error}</div>}
      <div className="action-bar">
        <button className="btn" onClick={onBack} disabled={busy}>
          고치기
        </button>
        <button className="btn primary big" onClick={onSubmit} disabled={busy}>
          {busy ? "제출하는 중…" : submitLabel}
        </button>
      </div>
    </div>
  );
}
