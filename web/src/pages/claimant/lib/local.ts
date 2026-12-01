// What the device keeps (design.md 8.1 기기에 저장하는 것): only typed text (7 days), claimant info when the user
// opted in, and remembered-device secrets. Nothing at all in "공용 기기" mode. Receipt files are never stored.
const FORM_KEY = "epc.claim.form.v1";
const CLAIMANT_KEY = "epc.claim.claimant.v1";
const DEVICES_KEY = "epc.claim.devices.v1";
const WEEK = 7 * 86400_000;

function read<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function write(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* storage full or disabled: ignore */
  }
}

export function saveFormText<T>(form: T) {
  write(FORM_KEY, { savedAt: Date.now(), form });
}
export function loadFormText<T>(): T | null {
  const v = read<{ savedAt: number; form: T }>(FORM_KEY);
  if (!v || Date.now() - v.savedAt > WEEK) {
    localStorage.removeItem(FORM_KEY);
    return null;
  }
  return v.form;
}
export const clearFormText = () => localStorage.removeItem(FORM_KEY);

export const saveClaimantInfo = <T,>(info: T) => write(CLAIMANT_KEY, info);
export const loadClaimantInfo = <T,>() => read<T>(CLAIMANT_KEY);
export const clearClaimantInfo = () => localStorage.removeItem(CLAIMANT_KEY);

const emailKey = (e: string) => e.trim().toLowerCase();
export function deviceSecretFor(email: string): string | null {
  return read<Record<string, string>>(DEVICES_KEY)?.[emailKey(email)] ?? null;
}
export function anyDeviceSecrets(): string[] {
  return Object.values(read<Record<string, string>>(DEVICES_KEY) ?? {});
}
export function rememberDevice(email: string, secret: string) {
  write(DEVICES_KEY, { ...(read<Record<string, string>>(DEVICES_KEY) ?? {}), [emailKey(email)]: secret });
}
export function forgetDeviceSecret(email?: string) {
  if (!email) return localStorage.removeItem(DEVICES_KEY);
  const all = read<Record<string, string>>(DEVICES_KEY) ?? {};
  delete all[emailKey(email)];
  write(DEVICES_KEY, all);
}

// 6.9.1: a device that turned auto-read on before (normal mode only) remembers the notice version, so the next
// draft only HIGHLIGHTS [켜기]. It never turns anything on by itself. Never read or written in public-device mode.
const OCR_KEY = "epc.claim.ocrOn.v1";
export const rememberOcrOn = (noticeVersion: string) => write(OCR_KEY, noticeVersion);
export const rememberedOcrOn = () => read<string>(OCR_KEY);
export const forgetOcrOn = () => localStorage.removeItem(OCR_KEY);

/** Public-device mode: wipe everything this module stored. */
export function wipeAll() {
  [FORM_KEY, CLAIMANT_KEY, DEVICES_KEY, OCR_KEY].forEach((k) => localStorage.removeItem(k));
}
