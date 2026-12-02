// Review screen (design.md 8.1 step 7, 8.3.4 ④): one card laid out like a paper claim — check payee, how it is
// received and the mailing address shown large; classification; one line per receipt (date, merchant, amount, then
// item — description); total 28px/700. Bottom bar [고치기] / [제출하기].
// When a prefilled mail address or a different payee is in effect, the check line "이번 수표도 이 수취인·주소로
// 받습니다" must be checked before [제출하기] (bound to the payee/method/address combination by the page, Q52 F5).
// Cards with an own-claim notice show it with the [계속 청구] reason (6.10). Dates are shown as "2026년 3월 4일".
import { formatCents, parseDollarsToCents } from "@shared/money";
import { BottomBar, Button, Notice, Section } from "../../../ui";
import type { PubCommittee } from "../lib/codes";
import { allocationAmounts, claimedCents, ownDupNotice, totalCents, type OwnCheckResult, type UiForm } from "../lib/formModel";
import { koreanDateText } from "../lib/ocrState";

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
  /** "이번 수표도 이 수취인·주소로 받습니다": null = not asked. */
  payeeConfirm?: { checked: boolean; onChange: (checked: boolean) => void } | null;
}

export function ReviewPanel({ form, codes, busy, submitLabel, onBack, onSubmit, error, ownDup, payeeConfirm }: Props) {
  const committee = codes.find((c) => c.code === form.committeeCode);
  const dept = committee?.departments.find((d) => d.code === form.departmentCode);
  const itemName = (code: string) => dept?.items.find((i) => i.code === code)?.name ?? "";
  const payeeName = form.payeeOn ? form.payee.nameEn : form.claimant.nameEn;
  const a = form.payeeOn ? form.payee.address : form.claimant.address;
  const mail = form.claimant.delivery === "mail";
  const address = `${a.line1}${a.line2 ? ", " + a.line2 : ""}, ${a.city}, ${a.state.toUpperCase()} ${a.zip}`;
  const blocked = !!payeeConfirm && !payeeConfirm.checked;

  return (
    <div className="review">
      <Section className="review-card" aria-label="청구 내용 확인">
        <dl className="payee-confirm">
          <div>
            <dt>수표 수취인</dt>
            <dd className="big-line">{payeeName}</dd>
          </div>
          <div>
            <dt>받는 곳</dt>
            <dd className="big-line">{mail ? "우편으로 받기" : "교회에서 받기"}</dd>
          </div>
          {mail && (
            <div>
              <dt>보낼 주소</dt>
              <dd className="big-line">{address}</dd>
            </div>
          )}
        </dl>
        {payeeConfirm && (
          <label className="row payee-check">
            <input type="checkbox" checked={payeeConfirm.checked} onChange={(e) => payeeConfirm.onChange(e.target.checked)} />
            이번 수표도 이 수취인·주소로 받습니다
          </label>
        )}
        <hr className="ui-divider" />
        <p className="review-org">
          {committee?.name} · {dept?.name}
        </p>
        <ol className="review-receipts">
          {form.receipts.map((r, i) => {
            const own = ownDup?.[r.receiptId] ? ownDupNotice(ownDup[r.receiptId]!) : null;
            const receipt = parseDollarsToCents(r.receiptAmount) ?? 0;
            const claimed = claimedCents(r);
            return (
              <li key={r.receiptId} className="review-receipt">
                <div className="review-line">
                  <span className="review-no">{i + 1}</span>
                  <span className="review-date">{koreanDateText(r.receiptDate)}</span>
                  <span className="review-merchant">{r.noMerchant ? "[상호 없음]" : r.merchant}</span>
                  <strong className="review-amount">{formatCents(claimed)}</strong>
                </div>
                <ul className="review-allocs">
                  {r.allocations.map((al, j) => (
                    <li key={al.key}>
                      {al.itemCode} {itemName(al.itemCode)} — {al.description}
                      {r.allocations.length > 1 ? ` ${formatCents(allocationAmounts(r)[j] ?? 0)}` : ""}
                    </li>
                  ))}
                </ul>
                <p className="review-meta">
                  파일 {r.files.length}개
                  {claimed < receipt && ` · 영수증 ${formatCents(receipt)} 중 일부만 청구: ${r.partialReason}`}
                  {r.exceptionReason && ` · 다른 영수증 사유: ${r.exceptionReason}`}
                </p>
                {own && (
                  <div className="own-dup-notice review-meta">
                    {own.lines.map((t) => (
                      <p key={t}>{t}</p>
                    ))}
                  </div>
                )}
                {r.duplicateAck?.reason.trim() && <p className="review-meta">[계속 청구] 이유: {r.duplicateAck.reason}</p>}
              </li>
            );
          })}
        </ol>
        <hr className="ui-divider" />
        <p className="review-claimant">
          청구인 {form.claimant.nameKo} ({form.claimant.nameEn})
        </p>
        <div className="review-total">
          <span>합계</span>
          <strong className="total-big">{formatCents(totalCents(form))}</strong>
        </div>
      </Section>
      {error && (
        <Notice tone="error" live>
          {error}
        </Notice>
      )}
      {blocked && (
        <p id="payee-check-why" className="sr-only">
          위의 &quot;이번 수표도 이 수취인·주소로 받습니다&quot;를 체크해야 제출할 수 있습니다.
        </p>
      )}
      <BottomBar>
        <Button onClick={onBack} disabled={busy}>
          고치기
        </Button>
        <Button variant="primary" block={false} onClick={onSubmit} busy={busy} busyLabel="제출하는 중…" disabled={blocked} aria-describedby={blocked ? "payee-check-why" : undefined}>
          {submitLabel}
        </Button>
      </BottomBar>
    </div>
  );
}
