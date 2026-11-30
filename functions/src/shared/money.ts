// Money helpers. All amounts are integer cents (design.md ch.5).

/**
 * Parse a user-entered dollar string ("12", "12.3", "12.34", "1,234.50") into cents.
 * Rejects negatives, more than two decimal places, and non-numeric input. Returns null on error.
 */
export function parseDollarsToCents(input: string): number | null {
  if (typeof input !== "string") return null;
  const s = input.trim().replace(/,/g, "").replace(/^\$/, "");
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  const cents = Number(whole) * 100 + Number((frac + "00").slice(0, 2));
  return Number.isSafeInteger(cents) ? cents : null;
}

export function formatCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toLocaleString("en-US");
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, "0")}`;
}

export function isPositiveCents(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}
