// 지난 청구 정보로 채우기 (design.md 8.1, 1.16 Q52/Q53, 27차 F4·F5, 28차 F5). Pure rules only, so they can be tested:
//   - applyPrefill: the server's values (getClaimantPrefill) go only into EMPTY fields; what was filled is remembered
//     as a snapshot of the filled values.
//   - "untouched" = the field still holds exactly the filled value. [지우기] (clearPrefill) empties only those.
//   - forStorage: prefilled personal fields (names, phone, addresses, payee) never go into the 7-day device save.
//   - payee confirm: when a prefilled mail address or a different payee is in effect, the review screen asks for
//     "이번 수표도 이 수취인·주소로 받습니다", bound to the payee / method / address combination shown then.
import { emptyAddress, type Delivery, type UiAddress, type UiForm } from "./formModel";

/** getClaimantPrefill answer (functions/src/claimant/prefill.ts ClaimantPrefill). */
export interface PrefillAddress {
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  zip: string;
}
export interface ClaimantPrefill {
  committeeCode: string | null;
  departmentCode: string | null;
  claimant: { nameKo: string; nameEn: string; phone: string; delivery: Delivery; address: PrefillAddress | null };
  payeeDiffers: boolean;
  payee: { nameEn: string; address: PrefillAddress | null } | null;
}

/** The values put in by the prefill (only the fields that were empty and got a value). */
export interface PrefillSnapshot {
  committeeCode?: string;
  departmentCode?: string;
  nameKo?: string;
  nameEn?: string;
  phone?: string;
  delivery?: Delivery;
  address?: UiAddress;
  payee?: { nameEn: string; address: UiAddress };
}

const toUi = (a: PrefillAddress | null | undefined): UiAddress =>
  a ? { line1: a.line1 ?? "", line2: a.line2 ?? "", city: a.city ?? "", state: a.state ?? "", zip: a.zip ?? "" } : emptyAddress();

/** No address typed (the state box has a default, so it does not count). */
export const isBlankAddress = (a: UiAddress) => !a.line1.trim() && !a.line2.trim() && !a.city.trim() && !a.zip.trim();
const sameAddress = (a: UiAddress, b: UiAddress) =>
  a.line1 === b.line1 && a.line2 === b.line2 && a.city === b.city && a.state === b.state && a.zip === b.zip;

export const hasSnapshot = (s: PrefillSnapshot | null | undefined): s is PrefillSnapshot => !!s && Object.keys(s).length > 0;

/** Put the last claim's values into the empty fields. Receipts are never touched. */
export function applyPrefill(form: UiForm, p: ClaimantPrefill): { form: UiForm; filled: PrefillSnapshot } {
  const filled: PrefillSnapshot = {};
  let f: UiForm = form;
  if (!f.committeeCode && p.committeeCode) {
    f = { ...f, committeeCode: p.committeeCode, departmentCode: "" };
    filled.committeeCode = p.committeeCode;
  }
  if (!f.departmentCode && p.departmentCode && f.committeeCode === p.committeeCode) {
    f = { ...f, departmentCode: p.departmentCode };
    filled.departmentCode = p.departmentCode;
  }
  const c = { ...f.claimant };
  for (const k of ["nameKo", "nameEn", "phone"] as const) {
    if (!c[k].trim() && p.claimant[k]?.trim()) {
      c[k] = p.claimant[k];
      filled[k] = p.claimant[k];
    }
  }
  // 우편이면 청구인 주소 (8.1 채우는 칸). "Empty" delivery = still the default (pickup) with no address typed.
  if (p.claimant.delivery === "mail" && c.delivery === "pickup" && isBlankAddress(c.address)) {
    c.delivery = "mail";
    filled.delivery = "mail";
  }
  if (p.claimant.delivery === "mail" && p.claimant.address && isBlankAddress(c.address)) {
    c.address = toUi(p.claimant.address);
    filled.address = c.address;
  }
  f = { ...f, claimant: c };
  // 수령인이 다른 경우: only when the last claim had one; the section opens (payeeOn).
  if (p.payee && !f.payeeOn && !f.payee.nameEn.trim() && isBlankAddress(f.payee.address)) {
    const payee = { nameEn: p.payee.nameEn, address: toUi(p.payee.address) };
    f = { ...f, payeeOn: true, payee };
    filled.payee = payee;
  }
  return { form: f, filled };
}

/** Combine the snapshot of an earlier fill with a new one (re-verification fills more empty fields). */
export function mergeSnapshots(a: PrefillSnapshot | null, b: PrefillSnapshot): PrefillSnapshot {
  return { ...(a ?? {}), ...b };
}

/**
 * Empty the prefilled fields the user has not changed ([지우기]; `personalOnly`: only names, phone, delivery,
 * addresses and payee, for device storage and when the email verification is lost). Fields the user changed and
 * receipts stay. Returns the form and what is left of the snapshot (the classification when personalOnly).
 */
export function clearPrefill(form: UiForm, s: PrefillSnapshot | null, opts: { personalOnly?: boolean } = {}): { form: UiForm; rest: PrefillSnapshot | null } {
  if (!hasSnapshot(s)) return { form, rest: null };
  let f = form;
  const rest: PrefillSnapshot = {};
  if (!opts.personalOnly) {
    const deptUntouched = s.departmentCode !== undefined && f.departmentCode === s.departmentCode;
    if (s.committeeCode !== undefined && f.committeeCode === s.committeeCode && (deptUntouched || !f.departmentCode)) {
      f = { ...f, committeeCode: "", departmentCode: "" };
    } else if (deptUntouched) {
      f = { ...f, departmentCode: "" };
    }
  } else {
    if (s.committeeCode !== undefined) rest.committeeCode = s.committeeCode;
    if (s.departmentCode !== undefined) rest.departmentCode = s.departmentCode;
  }
  const c = { ...f.claimant };
  for (const k of ["nameKo", "nameEn", "phone"] as const) if (s[k] !== undefined && c[k] === s[k]) c[k] = "";
  if (s.address && sameAddress(c.address, s.address)) c.address = emptyAddress();
  // Back to the default method only when no address of the user's own is left behind it.
  if (s.delivery !== undefined && c.delivery === s.delivery && isBlankAddress(c.address)) c.delivery = "pickup";
  f = { ...f, claimant: c };
  if (s.payee && f.payeeOn && f.payee.nameEn === s.payee.nameEn && sameAddress(f.payee.address, s.payee.address)) {
    f = { ...f, payeeOn: false, payee: { nameEn: "", address: emptyAddress() } };
  }
  return { form: f, rest: hasSnapshot(rest) ? rest : null };
}

/** The copy of the form that may be saved on the device: prefilled, untouched personal fields left out (27차 F4). */
export const forStorage = (form: UiForm, s: PrefillSnapshot | null): UiForm => clearPrefill(form, s, { personalOnly: true }).form;

/** Claimant and payee contacts removed (old saves whose owner email is unknown, 8.1). */
export function withoutContacts<T extends Partial<UiForm>>(form: T): T {
  return {
    ...form,
    claimant: { nameKo: "", nameEn: "", phone: "", delivery: "pickup", address: emptyAddress() },
    payeeOn: false,
    payee: { nameEn: "", address: emptyAddress() },
  };
}

// ---------- 이번 수표 확인 (27차 F5, 28차 F5) ----------

/**
 * A prefilled mail address or a prefilled different payee is in effect now: the review screen asks to confirm the
 * check payee and address. Not asked for church pickup by the claimant.
 */
export function needsPayeeConfirm(form: UiForm, s: PrefillSnapshot | null): boolean {
  if (!hasSnapshot(s)) return false;
  if (s.payee && form.payeeOn) return true;
  return form.claimant.delivery === "mail" && !form.payeeOn && (!!s.address || s.delivery === "mail");
}

/** The payee / method / address combination the confirmation is bound to; any change needs a new check. */
export function payeeConfirmKey(form: UiForm): string {
  const name = (form.payeeOn ? form.payee.nameEn : form.claimant.nameEn).trim();
  const a = form.payeeOn ? form.payee.address : form.claimant.address;
  const where = form.claimant.delivery === "mail" ? [a.line1, a.line2, a.city, a.state, a.zip].map((x) => x.trim()) : null;
  return JSON.stringify([name, form.payeeOn, form.claimant.delivery, where]);
}
