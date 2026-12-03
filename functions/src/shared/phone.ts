// US phone numbers (design 9.14.4 개인 전화: 미국 번호 형식, +1로 정규화). Shared by the server and the web form.

/**
 * "+1XXXXXXXXXX" for a US number typed with any punctuation ("(408) 555-1234", "408.555.1234", "+1 408 555 1234",
 * "14085551234"), else null. NANP rules: area code and exchange start with 2-9.
 */
export function normalizeUsPhone(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 40) return null;
  if (!/^[\d\s()+.\-]+$/.test(raw.trim())) return null;
  let d = raw.replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  if (d.length !== 10) return null;
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(d)) return null;
  return `+1${d}`;
}

/** "+14085551234" -> "(408) 555-1234" for display; anything else is returned as is. */
export function formatUsPhone(e164: string | null | undefined): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 ?? "");
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : (e164 ?? "");
}
