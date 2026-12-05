// Review screen (design.md 8.5.2): total, payee and delivery, then receipt details and individual edit buttons.
// The bottom bar keeps the whole-form edit and submit actions.
// When a prefilled mail address or a different payee is in effect, the check line "이번 수표도 이 수취인·주소로
// 받습니다" must be checked before [제출하기] (bound to the payee/method/address combination by the page, Q52 F5).
// Cards with an own-claim notice show it with the [계속 청구] reason (6.10). Dates are shown as "2026년 3월 4일".
import { formatCents, parseDollarsToCents } from "@shared/money";
import { BottomBar, Button, Notice, Section } from "../../../ui";
import type { PubCommittee } from "../lib/codes";
import { allocationAmounts, claimedCents, ownDupNotice, totalCents, type OwnCheckResult, type UiForm } from "../lib/formModel";
import { longDate, useT } from "../../../i18n";

interface Props {
  /** Current 6.10 own-claim results per card (from the form screen). */
  ownDup?: Record<string, OwnCheckResult | null>;
  form: UiForm;
  codes: PubCommittee[];
  busy: boolean;
  submitLabel: string;
  onBack: () => void;
  onEditReceipt: (receiptId: string) => void;
  onSubmit: () => void;
  error: string | null;
  /** "이번 수표도 이 수취인·주소로 받습니다": null = not asked. */
  payeeConfirm?: { checked: boolean; onChange: (checked: boolean) => void } | null;
}

export function ReviewPanel({ form, codes, busy, submitLabel, onBack, onEditReceipt, onSubmit, error, ownDup, payeeConfirm }: Props) {
  const t = useT();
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
      <Section className="review-card" aria-label={t("rv.aria")}>
        <div className="review-total">
          <span>{t("rv.total")}</span>
          <strong className="total-big">{formatCents(totalCents(form))}</strong>
        </div>
        <hr className="ui-divider" />
        <dl className="payee-confirm">
          <div>
            <dt>{t("rv.payee")}</dt>
            <dd className="big-line">{payeeName}</dd>
          </div>
          <div>
            <dt>{t("rv.where")}</dt>
            <dd className="big-line">{mail ? t("c.mail") : t("c.pickup")}</dd>
          </div>
          {mail && (
            <div>
              <dt>{t("rv.address")}</dt>
              <dd className="big-line">{address}</dd>
            </div>
          )}
        </dl>
        {payeeConfirm && (
          <label className="row payee-check">
            <input type="checkbox" checked={payeeConfirm.checked} onChange={(e) => payeeConfirm.onChange(e.target.checked)} />
            {t("rv.confirm")}
          </label>
        )}
        <hr className="ui-divider" />
        <p className="review-org">
          {committee?.name} · {dept?.name}
        </p>
        <ol className="review-receipts">
          {form.receipts.map((r, i) => {
            const own = ownDup?.[r.receiptId] ? ownDupNotice(ownDup[r.receiptId]!, t) : null;
            const receipt = parseDollarsToCents(r.receiptAmount) ?? 0;
            const claimed = claimedCents(r);
            return (
              <li key={r.receiptId} className="review-receipt">
                <div className="review-line">
                  <span className="review-merchant">{r.noMerchant ? t("c.noMerchantTag") : r.merchant}</span>
                  <strong className="review-amount">{formatCents(claimed)}</strong>
                </div>
                <div className="review-receipt-meta review-meta">
                  <span>{longDate(t, r.receiptDate)}</span>
                  <span>{t("rc.title", { n: i + 1 })}</span>
                  <span>{t("rv.files", { n: r.files.length })}</span>
                </div>
                <ul className="review-allocs">
                  {r.allocations.map((al, j) => (
                    <li key={al.key}>
                      {al.itemCode} {itemName(al.itemCode)} — {al.description}
                      {r.allocations.length > 1 ? ` ${formatCents(allocationAmounts(r)[j] ?? 0)}` : ""}
                    </li>
                  ))}
                </ul>
                {claimed < receipt && <p className="review-meta">{t("rv.partial", { amount: formatCents(receipt), reason: r.partialReason })}</p>}
                {r.exceptionReason && <p className="review-meta">{t("rv.exception", { reason: r.exceptionReason })}</p>}
                {own && (
                  <div className="own-dup-notice review-meta">
                    {own.lines.map((line) => (
                      <p key={line}>{line}</p>
                    ))}
                  </div>
                )}
                {r.duplicateAck?.reason.trim() && <p className="review-meta">{t("rv.dupAck", { reason: r.duplicateAck.reason })}</p>}
                <Button
                  variant="text"
                  className="review-edit-receipt"
                  aria-label={t("rv.editReceiptNamed", { n: i + 1 })}
                  onClick={() => onEditReceipt(r.receiptId)}
                  disabled={busy}
                >
                  {t("rv.editReceipt")}
                </Button>
              </li>
            );
          })}
        </ol>
        <hr className="ui-divider" />
        <p className="review-claimant">
          {t("rv.claimant", { ko: form.claimant.nameKo, en: form.claimant.nameEn })}
        </p>
      </Section>
      {error && (
        <Notice tone="error" live>
          {error}
        </Notice>
      )}
      {blocked && (
        <p id="payee-check-why" className="sr-only">
          {t("rv.why")}
        </p>
      )}
      <BottomBar>
        <Button onClick={onBack} disabled={busy}>
          {t("rv.back")}
        </Button>
        <Button variant="primary" block={false} onClick={onSubmit} busy={busy} busyLabel={t("rv.submitting")} disabled={blocked} aria-describedby={blocked ? "payee-check-why" : undefined}>
          {submitLabel}
        </Button>
      </BottomBar>
    </div>
  );
}
