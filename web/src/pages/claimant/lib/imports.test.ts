import { expect, it } from "vitest";

const modules = import.meta.glob<string>([
  "../**/*.{ts,tsx}",
  "../../payments/ClaimDepositPage.tsx",
  "!../**/*.test.{ts,tsx}",
], { eager: true, query: "?raw", import: "default" });

it("keeps claimant screens off the default Firebase app, including upload and deposit", () => {
  const prohibited = new Set(["/src/lib/api", "/src/lib/firebase", "/src/lib/firebaseStorage", "/src/lib/session"]);
  for (const [file, code] of Object.entries(modules)) {
    const module = new URL(file, "https://fixture.invalid/src/pages/claimant/lib/imports.test.ts");
    for (const match of code.matchAll(/(?:from\s+|import\(\s*)["'](\.[^"']+)["']/g)) {
      const imported = new URL(match[1], module).pathname;
      expect(prohibited.has(imported), `${module.pathname} → ${imported}`).toBe(false);
    }
    expect(code, module.pathname).not.toMatch(/\bsignOut\b/);
  }
});
