// What the device keeps (design.md 8.1 기기에 저장하는 것, 10.3 기기 기억):
//   - the typed text of the claim being written (7 days), tagged with the verified email it belongs to and loaded
//     only after that same email is verified again. Personal fields filled from the last claim (8.1 Q52) are never
//     put in it (the page strips them before saving). Receipt files are never stored.
//   - remembered-device secrets per email (issued by the server after a code verification of a new claim).
// Nothing is written in "공용 기기" mode. The old "다음에도 이 정보 채우기" value and the contacts of the old
// (email-less) saved form are wiped on the next visit (migrateLegacy).
// v3 (1.20.1): saves no longer contain values auto-read from photos. v2 saves may, so they are dropped, not migrated.
const FORM_KEY = "epc.claim.form.v3";
const LEGACY_FORM_KEY = "epc.claim.form.v1";
const STALE_FORM_KEY = "epc.claim.form.v2";
const LEGACY_CLAIMANT_KEY = "epc.claim.claimant.v1";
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
function remove(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* storage disabled */
  }
}

export const emailKey = (e: string) => e.trim().toLowerCase();

interface SavedForm<T> {
  savedAt: number;
  /** Verified email the text belongs to; null = an old save of unknown owner (contacts already removed). */
  emailKey: string | null;
  form: T;
}

/** Save the claim text being written for this verified email (the caller strips prefilled personal fields). */
export function saveFormText<T>(email: string, form: T) {
  write(FORM_KEY, { savedAt: Date.now(), emailKey: emailKey(email), form } satisfies SavedForm<T>);
}

/**
 * The saved claim text for this verified email (or an old save of unknown owner, whose contacts were removed), or
 * null. Expired saves are removed.
 */
export function loadFormText<T>(email: string): T | null {
  const v = read<SavedForm<T>>(FORM_KEY);
  if (!v) return null;
  if (Date.now() - v.savedAt > WEEK) {
    remove(FORM_KEY);
    return null;
  }
  return v.emailKey === null || v.emailKey === emailKey(email) ? v.form : null;
}
export const clearFormText = () => remove(FORM_KEY);

/**
 * Run once when the claim screen opens: remove the old "다음에도 이 정보 채우기" storage and turn an old saved form
 * (no email) into one without claimant/payee contacts.
 */
export function migrateLegacy(stripContacts: (form: unknown) => unknown) {
  remove(LEGACY_CLAIMANT_KEY);
  // v1 and v2 saves may hold values auto-read from photos that are no longer there: drop them (7-day text only).
  void stripContacts;
  remove(LEGACY_FORM_KEY);
  remove(STALE_FORM_KEY);
}

// ---------- remembered devices (10.3 기기 기억) ----------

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
  if (!email) return remove(DEVICES_KEY);
  const all = read<Record<string, string>>(DEVICES_KEY) ?? {};
  delete all[emailKey(email)];
  write(DEVICES_KEY, all);
}

// Key of the old (1.13) auto-read [켜기] memory; no longer written (1.14 has no switch), only wiped.
const OCR_KEY = "epc.claim.ocrOn.v1";

/**
 * Public-device mode: wipe the saved claim text and old values. Remembered-device secrets are kept (10.3: the
 * 공용 기기 check only stops using/creating them in this claim; [이 기기 잊기] removes them).
 */
export function wipeAll() {
  [FORM_KEY, LEGACY_FORM_KEY, LEGACY_CLAIMANT_KEY, OCR_KEY].forEach(remove);
}
