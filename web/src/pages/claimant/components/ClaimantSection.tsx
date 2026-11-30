// Claimant info and payee (design.md 8.1 steps 5–6). Phone and addresses are only shown to finance/admin.
import type { UiAddress, UiForm } from "../lib/formModel";

function AddressFields({ value, onChange, idPrefix }: { value: UiAddress; onChange: (a: UiAddress) => void; idPrefix: string }) {
  const set = (k: keyof UiAddress) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  return (
    <div className="stack" style={{ gap: 0 }}>
      <div className="field">
        <label htmlFor={`${idPrefix}-l1`}>주소 (Street)</label>
        <input id={`${idPrefix}-l1`} autoComplete="address-line1" value={value.line1} onChange={set("line1")} />
      </div>
      <div className="field">
        <label htmlFor={`${idPrefix}-l2`}>주소 2 (Apt, Suite 등, 선택)</label>
        <input id={`${idPrefix}-l2`} autoComplete="address-line2" value={value.line2} onChange={set("line2")} />
      </div>
      <div className="row address-row">
        <div className="field" style={{ flex: 2 }}>
          <label htmlFor={`${idPrefix}-city`}>도시 (City)</label>
          <input id={`${idPrefix}-city`} autoComplete="address-level2" value={value.city} onChange={set("city")} />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label htmlFor={`${idPrefix}-st`}>주 (State)</label>
          <input id={`${idPrefix}-st`} autoComplete="address-level1" maxLength={2} value={value.state} onChange={set("state")} />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label htmlFor={`${idPrefix}-zip`}>우편번호</label>
          <input id={`${idPrefix}-zip`} autoComplete="postal-code" inputMode="numeric" value={value.zip} onChange={set("zip")} />
        </div>
      </div>
    </div>
  );
}

interface Props {
  form: UiForm;
  onChange: (f: UiForm) => void;
  email: string;
  publicDevice: boolean;
  rememberInfo: boolean;
  onRememberInfo: (v: boolean) => void;
}

export function ClaimantSection({ form, onChange, email, publicDevice, rememberInfo, onRememberInfo }: Props) {
  const c = form.claimant;
  const setC = (patch: Partial<UiForm["claimant"]>) => onChange({ ...form, claimant: { ...c, ...patch } });
  return (
    <section className="card stack" aria-label="청구인 정보">
      <h2 style={{ margin: 0 }}>청구인 정보</h2>
      <p className="muted" style={{ margin: 0 }}>이메일: {email} (확인됨)</p>
      <div className="field">
        <label htmlFor="cl-nameko">한글 이름</label>
        <input id="cl-nameko" autoComplete="name" value={c.nameKo} onChange={(e) => setC({ nameKo: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="cl-nameen">영문 이름 (수표에 적히는 이름)</label>
        <input id="cl-nameen" autoCapitalize="characters" value={c.nameEn} placeholder="GILDONG HONG" onChange={(e) => setC({ nameEn: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="cl-phone">전화</label>
        <input id="cl-phone" type="tel" autoComplete="tel" value={c.phone} onChange={(e) => setC({ phone: e.target.value })} />
      </div>
      <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
        <label>수표 받는 방법</label>
        <label className="row" style={{ fontWeight: 400 }}>
          <input type="radio" name="delivery" checked={c.delivery === "pickup"} onChange={() => setC({ delivery: "pickup" })} /> 교회에서 받기
        </label>
        <label className="row" style={{ fontWeight: 400 }}>
          <input type="radio" name="delivery" checked={c.delivery === "mail"} onChange={() => setC({ delivery: "mail" })} /> 우편으로 받기
        </label>
      </fieldset>
      {c.delivery === "mail" && !form.payeeOn && <AddressFields idPrefix="cl-addr" value={c.address} onChange={(a) => setC({ address: a })} />}

      <details open={form.payeeOn} className="payee-box">
        <summary>수표 수령인이 청구인과 다른 경우</summary>
        <label className="row" style={{ fontWeight: 400, marginTop: "0.5rem" }}>
          <input type="checkbox" checked={form.payeeOn} onChange={(e) => onChange({ ...form, payeeOn: e.target.checked })} />
          다른 사람 이름으로 수표를 받습니다
        </label>
        {form.payeeOn && (
          <>
            <div className="field">
              <label htmlFor="cl-payee">수령인 영문 이름</label>
              <input id="cl-payee" autoCapitalize="characters" value={form.payee.nameEn} onChange={(e) => onChange({ ...form, payee: { ...form.payee, nameEn: e.target.value } })} />
            </div>
            {c.delivery === "mail" && (
              <AddressFields idPrefix="cl-paddr" value={form.payee.address} onChange={(a) => onChange({ ...form, payee: { ...form.payee, address: a } })} />
            )}
          </>
        )}
      </details>

      {!publicDevice && (
        <label className="row" style={{ fontWeight: 400 }}>
          <input type="checkbox" checked={rememberInfo} onChange={(e) => onRememberInfo(e.target.checked)} />
          다음에도 이 청구인 정보를 자동으로 채우기 (이 기기에 저장)
        </label>
      )}
    </section>
  );
}
