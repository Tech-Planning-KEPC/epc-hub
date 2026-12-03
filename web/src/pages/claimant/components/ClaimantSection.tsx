// 청구인 card (design.md 8.1 steps 5–6, 8.3.4 ③): names, phone, 수표 받는 방법 (ChoiceTiles), mail address, and the
// folded "수표 수령인이 다를 때" area. Opening that area means a different payee (payeeOn); closing it means the
// payee values are not submitted. Phone and addresses are only shown to finance/admin.
import { ChoiceTiles, Field, Icon, Section } from "../../../ui";
import type { Delivery, UiAddress, UiForm } from "../lib/formModel";
import { useT } from "../../../i18n";

function AddressFields({ value, onChange, idPrefix, errors }: { value: UiAddress; onChange: (a: UiAddress) => void; idPrefix: string; errors: Errors }) {
  const t = useT();
  const e = (k: string) => errors[`${idPrefix}-${k}`];
  const set = (k: keyof UiAddress) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  return (
    <div className="address-fields">
      <Field label={t("cs.street")} required error={e("l1")}>
        <input id={`${idPrefix}-l1`} autoComplete="address-line1" value={value.line1} onChange={set("line1")} />
      </Field>
      <Field label={t("cs.line2")} optional>
        <input id={`${idPrefix}-l2`} autoComplete="address-line2" value={value.line2} onChange={set("line2")} />
      </Field>
      <div className="address-row">
        <Field label={t("cs.city")} required className="grow" error={e("city")}>
          <input id={`${idPrefix}-city`} autoComplete="address-level2" value={value.city} onChange={set("city")} />
        </Field>
        <Field label={t("cs.state")} required error={e("st")}>
          <input id={`${idPrefix}-st`} autoComplete="address-level1" maxLength={2} value={value.state} onChange={set("state")} />
        </Field>
        <Field label={t("cs.zip")} required error={e("zip")}>
          <input id={`${idPrefix}-zip`} autoComplete="postal-code" inputMode="numeric" value={value.zip} onChange={set("zip")} />
        </Field>
      </div>
    </div>
  );
}

/** Error text per field DOM id (shown after [확인 화면으로]). */
type Errors = Record<string, string | undefined>;

interface Props {
  errors?: Errors;
  form: UiForm;
  onChange: (f: UiForm) => void;
  /** The verified email, shown as a small line. */
  email: string;
}

export function ClaimantSection({ form, onChange, email, errors = {} }: Props) {
  const t = useT();
  const c = form.claimant;
  const setC = (patch: Partial<UiForm["claimant"]>) => onChange({ ...form, claimant: { ...c, ...patch } });
  return (
    <Section title={t("cs.title")} aria-label={t("cs.aria")} className="claimant-section">
      {email ? <p className="claimant-email">{email} <span className="ok">{t("cs.verified")}</span></p> : null}
      <Field label={t("cs.nameKo")} required error={errors["cl-nameko"]}>
        <input id="cl-nameko" autoComplete="name" value={c.nameKo} onChange={(e) => setC({ nameKo: e.target.value })} />
      </Field>
      <Field label={t("cs.nameEn")} required error={errors["cl-nameen"]}>
        <input id="cl-nameen" autoCapitalize="characters" value={c.nameEn} placeholder="GILDONG HONG" onChange={(e) => setC({ nameEn: e.target.value })} />
      </Field>
      <Field label={t("cs.phone")} required error={errors["cl-phone"]}>
        <input id="cl-phone" type="tel" autoComplete="tel" value={c.phone} onChange={(e) => setC({ phone: e.target.value })} />
      </Field>
      <ChoiceTiles<Delivery>
        legend={t("cs.delivery")}
        name="delivery"
        value={c.delivery}
        options={[
          { value: "pickup", label: t("c.pickup") },
          { value: "mail", label: t("c.mail") },
        ]}
        onChange={(v) => setC({ delivery: v })}
      />
      {c.delivery === "mail" && !form.payeeOn && <AddressFields idPrefix="cl-addr" errors={errors} value={c.address} onChange={(a) => setC({ address: a })} />}

      <div className="payee-box">
        <button
          type="button"
          className="payee-toggle"
          aria-expanded={form.payeeOn}
          aria-controls="cl-payee-area"
          onClick={() => onChange({ ...form, payeeOn: !form.payeeOn })}
        >
          <Icon name={form.payeeOn ? "chevron-down" : "chevron-right"} />
          {t("cs.payeeToggle")}
        </button>
        {form.payeeOn && (
          <div id="cl-payee-area" className="payee-area">
            <Field label={t("cs.payeeName")} required error={errors["cl-payee"]}>
              <input
                id="cl-payee"
                autoCapitalize="characters"
                value={form.payee.nameEn}
                onChange={(e) => onChange({ ...form, payee: { ...form.payee, nameEn: e.target.value } })}
              />
            </Field>
            {c.delivery === "mail" && (
              <AddressFields idPrefix="cl-paddr" errors={errors} value={form.payee.address} onChange={(a) => onChange({ ...form, payee: { ...form.payee, address: a } })} />
            )}
          </div>
        )}
      </div>
    </Section>
  );
}
