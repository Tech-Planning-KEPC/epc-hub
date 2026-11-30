// Merchant normalization for duplicate checks (design.md 6.8 정규화 규칙). Narrow on purpose:
// case-fold, trim, collapse spaces, strip trailing corporate forms and explicit store-number patterns only.
// Words like WHOLESALE are kept. Returns null if nothing remains (input is then rejected; use [상호 없음]).

const CORP = /(?:[\s,.]+(?:INC|LLC|CORP|CO|LTD)\.?)+$/i; // needs a separator before, so "TACO" keeps "CO"
// Store numbers must stand alone: "#123", " STORE 45", " NO. 7" — not "CASINO 7" or "RESTORE 5".
const STORE_NO = /(?:(?:^|\s)(?:#\s*\d+|STORE\s+\d+|NO\.?\s*\d+))+$/i;

export function normalizeMerchant(input: string): string | null {
  let s = (input ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toUpperCase();
  // Strip repeatedly: "COSTCO #123 INC" -> "COSTCO".
  for (let i = 0; i < 4; i++) {
    const before = s;
    s = s.replace(CORP, "").replace(STORE_NO, "").trim().replace(/[\s,.\-]+$/, "").trim();
    if (s === before) break;
  }
  return s.length ? s.toLowerCase() : null;
}
