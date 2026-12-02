// 지난 청구 정보로 채우기 rules (design 8.1 Q52, 27차 F4·F5, 28차 F5).
import { describe, expect, it } from "vitest";
import { emptyAddress, emptyForm, newReceipt, toServerForm, type UiForm } from "./formModel";
import {
  applyPrefill,
  clearPrefill,
  forStorage,
  hasSnapshot,
  mergeSnapshots,
  needsPayeeConfirm,
  payeeConfirmKey,
  withoutContacts,
  type ClaimantPrefill,
} from "./prefill";

const ADDR = { line1: "1 Main St", line2: null, city: "Los Angeles", state: "CA", zip: "90001" };
const pickup = (over: Partial<ClaimantPrefill> = {}): ClaimantPrefill => ({
  committeeCode: "2",
  departmentCode: "2.1",
  claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", phone: "213-555-0100", delivery: "pickup", address: null },
  payeeDiffers: false,
  payee: null,
  ...over,
});
const mail = (over: Partial<ClaimantPrefill> = {}) =>
  pickup({ claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", phone: "213-555-0100", delivery: "mail", address: ADDR }, ...over });
const withPayee = () => mail({ payeeDiffers: true, payee: { nameEn: "MOM HONG", address: { ...ADDR, line1: "9 Oak Ave" } } });

describe("applying the last claim's values", () => {
  it("fills empty classification and claimant fields; receipts untouched", () => {
    const f = emptyForm();
    const { form, filled } = applyPrefill(f, pickup());
    expect(form.committeeCode).toBe("2");
    expect(form.departmentCode).toBe("2.1");
    expect(form.claimant).toMatchObject({ nameKo: "홍길동", nameEn: "GILDONG HONG", phone: "213-555-0100", delivery: "pickup" });
    expect(form.receipts).toBe(f.receipts);
    expect(filled).toEqual({ committeeCode: "2", departmentCode: "2.1", nameKo: "홍길동", nameEn: "GILDONG HONG", phone: "213-555-0100" });
  });
  it("never overwrites a field that already has a value", () => {
    const f: UiForm = { ...emptyForm(), committeeCode: "3", claimant: { ...emptyForm().claimant, nameKo: "김철수" } };
    const { form, filled } = applyPrefill(f, pickup());
    expect(form.committeeCode).toBe("3");
    expect(form.departmentCode).toBe(""); // department of another committee is not filled
    expect(form.claimant.nameKo).toBe("김철수");
    expect(filled.nameKo).toBeUndefined();
    expect(filled.committeeCode).toBeUndefined();
  });
  it("a closed classification (null) stays empty; committee alone when only it is open", () => {
    const { form } = applyPrefill(emptyForm(), pickup({ departmentCode: null }));
    expect(form.committeeCode).toBe("2");
    expect(form.departmentCode).toBe("");
  });
  it("mail: method and address; a different payee opens the payee area", () => {
    const { form, filled } = applyPrefill(emptyForm(), withPayee());
    expect(form.claimant.delivery).toBe("mail");
    expect(form.claimant.address.line1).toBe("1 Main St");
    expect(form.payeeOn).toBe(true);
    expect(form.payee.nameEn).toBe("MOM HONG");
    expect(form.payee.address.line1).toBe("9 Oak Ave");
    expect(filled.payee?.nameEn).toBe("MOM HONG");
  });
  it("does not switch to mail when the user already typed an address", () => {
    const f = emptyForm();
    f.claimant.address = { ...emptyAddress(), line1: "My St" };
    const { form, filled } = applyPrefill(f, mail());
    expect(form.claimant.delivery).toBe("pickup");
    expect(form.claimant.address.line1).toBe("My St");
    expect(filled.delivery).toBeUndefined();
    expect(filled.address).toBeUndefined();
  });
  it("snapshots of two fills combine", () => {
    expect(mergeSnapshots({ nameKo: "a" }, { phone: "1" })).toEqual({ nameKo: "a", phone: "1" });
    expect(mergeSnapshots(null, { phone: "1" })).toEqual({ phone: "1" });
  });
});

describe("[지우기] and clearing", () => {
  it("empties only untouched prefilled fields; typed changes and receipts stay", () => {
    const { form, filled } = applyPrefill(emptyForm(), withPayee());
    const receipts = [{ ...newReceipt(), merchant: "Costco" }];
    const edited: UiForm = { ...form, receipts, claimant: { ...form.claimant, phone: "999-999-9999" } };
    const { form: cleared, rest } = clearPrefill(edited, filled);
    expect(rest).toBeNull();
    expect(cleared.committeeCode).toBe("");
    expect(cleared.departmentCode).toBe("");
    expect(cleared.claimant.nameKo).toBe("");
    expect(cleared.claimant.phone).toBe("999-999-9999");
    expect(cleared.claimant.delivery).toBe("pickup");
    expect(cleared.claimant.address).toEqual(emptyAddress());
    expect(cleared.payeeOn).toBe(false);
    expect(cleared.payee.nameEn).toBe("");
    expect(cleared.receipts).toBe(receipts);
  });
  it("keeps the committee when the user picked another department under it", () => {
    const { form, filled } = applyPrefill(emptyForm(), pickup());
    const cleared = clearPrefill({ ...form, departmentCode: "2.2" }, filled).form;
    expect(cleared.committeeCode).toBe("2");
    expect(cleared.departmentCode).toBe("2.2");
  });
  it("a user-edited address keeps the mail method", () => {
    const { form, filled } = applyPrefill(emptyForm(), mail());
    const edited = { ...form, claimant: { ...form.claimant, address: { ...form.claimant.address, line1: "2 New St" } } };
    const cleared = clearPrefill(edited, filled).form;
    expect(cleared.claimant.delivery).toBe("mail");
    expect(cleared.claimant.address.line1).toBe("2 New St");
  });
  it("an edited payee stays on", () => {
    const { form, filled } = applyPrefill(emptyForm(), withPayee());
    const cleared = clearPrefill({ ...form, payee: { ...form.payee, nameEn: "DAD HONG" } }, filled).form;
    expect(cleared.payeeOn).toBe(true);
    expect(cleared.payee.nameEn).toBe("DAD HONG");
  });
  it("personalOnly (device storage, lost verification) keeps the classification and its snapshot", () => {
    const { form, filled } = applyPrefill(emptyForm(), mail());
    const { form: f2, rest } = clearPrefill(form, filled, { personalOnly: true });
    expect(f2.committeeCode).toBe("2");
    expect(f2.claimant.nameEn).toBe("");
    expect(f2.claimant.address).toEqual(emptyAddress());
    expect(rest).toEqual({ committeeCode: "2", departmentCode: "2.1" });
    expect(clearPrefill(form, null).form).toBe(form);
  });
});

describe("device storage (27차 F4)", () => {
  it("prefilled personal fields are not saved; ones the user typed over are", () => {
    const { form, filled } = applyPrefill(emptyForm(), withPayee());
    const stored = forStorage({ ...form, claimant: { ...form.claimant, nameKo: "고친 이름" } }, filled);
    expect(stored.claimant.nameKo).toBe("고친 이름");
    expect(stored.claimant.nameEn).toBe("");
    expect(stored.claimant.phone).toBe("");
    expect(stored.claimant.address).toEqual(emptyAddress());
    expect(stored.payeeOn).toBe(false);
    expect(JSON.stringify(stored)).not.toContain("MOM HONG");
    expect(JSON.stringify(stored)).not.toContain("Main St");
    expect(stored.committeeCode).toBe("2");
  });
  it("old saves without an owner lose their contacts", () => {
    const { form } = applyPrefill(emptyForm(), withPayee());
    const s = withoutContacts(form);
    expect(s.claimant.nameKo).toBe("");
    expect(s.payeeOn).toBe(false);
    expect(s.committeeCode).toBe("2");
  });
});

describe("이번 수표 확인 (payee confirm)", () => {
  it("asked only when a prefilled mail address or different payee is in effect", () => {
    expect(needsPayeeConfirm(emptyForm(), null)).toBe(false);
    const p = applyPrefill(emptyForm(), pickup());
    expect(needsPayeeConfirm(p.form, p.filled)).toBe(false); // church pickup by the claimant
    const m = applyPrefill(emptyForm(), mail());
    expect(needsPayeeConfirm(m.form, m.filled)).toBe(true);
    // Switched to church pickup: no longer asked.
    expect(needsPayeeConfirm({ ...m.form, claimant: { ...m.form.claimant, delivery: "pickup" } }, m.filled)).toBe(false);
    const w = applyPrefill(emptyForm(), withPayee());
    expect(needsPayeeConfirm(w.form, w.filled)).toBe(true);
    // After [지우기] nothing is asked any more (the old values do not come back).
    const cleared = clearPrefill(w.form, w.filled).form;
    expect(needsPayeeConfirm(cleared, null)).toBe(false);
    expect(hasSnapshot(null)).toBe(false);
  });
  it("the check is bound to payee, method and address: any change needs a new check", () => {
    const { form } = applyPrefill(emptyForm(), withPayee());
    const key = payeeConfirmKey(form);
    expect(payeeConfirmKey({ ...form })).toBe(key);
    expect(payeeConfirmKey({ ...form, payee: { ...form.payee, nameEn: "DAD HONG" } })).not.toBe(key);
    expect(payeeConfirmKey({ ...form, payee: { ...form.payee, address: { ...form.payee.address, zip: "90002" } } })).not.toBe(key);
    expect(payeeConfirmKey({ ...form, claimant: { ...form.claimant, delivery: "pickup" } })).not.toBe(key);
    expect(payeeConfirmKey({ ...form, payeeOn: false })).not.toBe(key);
    // The claimant's own phone is not part of it.
    expect(payeeConfirmKey({ ...form, claimant: { ...form.claimant, phone: "1" } })).toBe(key);
  });
});

describe("hidden values are not submitted", () => {
  it("the claimant address only goes with mail to the claimant; the payee only when the area is open", () => {
    const { form } = applyPrefill(emptyForm(), withPayee());
    expect(toServerForm(form).claimant.address).toBeNull(); // mail goes to the payee
    expect(toServerForm(form).payee?.address?.line1).toBe("9 Oak Ave");
    const own = { ...form, payeeOn: false };
    expect(toServerForm(own).claimant.address?.line1).toBe("1 Main St");
    expect(toServerForm(own).payee).toBeNull();
    const pick = { ...own, claimant: { ...own.claimant, delivery: "pickup" as const } };
    expect(toServerForm(pick).claimant.address).toBeNull();
  });
});
