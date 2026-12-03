// Global teardown of the layout audit: checks every promised project reported (design 8.3.6 실패 계약 — a
// combination that did not run fails the run), writes <AUDIT>/summary.json and prints the top issues per screen.
// AUDIT_PARTIAL=1 (e.g. with --project=...) skips the "every project ran" check.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AUDIT_PROJECTS, OUT } from "./audit-lib";

export default async function auditTeardown() {
  const runId = process.env.AUDIT_RUN_ID;
  const notRun: string[] = [];
  const summary: Record<string, unknown> = {};
  const lines: string[] = [];
  for (const name of Object.keys(AUDIT_PROJECTS)) {
    const f = resolve(OUT, `report-${name}.json`);
    if (!existsSync(f)) { notRun.push(name); continue; }
    const r = JSON.parse(readFileSync(f, "utf8"));
    if (runId && r.runId !== runId) { notRun.push(`${name} (stale report)`); continue; }
    const perScreen: Record<string, { count: number; top: string[] }> = {};
    for (const [id, s] of Object.entries<any>(r.screens)) {
      if (!s.violations.length) continue;
      perScreen[id] = { count: s.violations.length, top: s.violations.slice(0, 3).map((v: any) => `[${v.rule}] ${v.detail}`) };
    }
    summary[name] = { engine: r.engine, viewport: r.viewport, violations: r.violationCount, missing: r.missing, errors: r.errors, screens: perScreen };
    lines.push(`${name} (${r.engine} ${r.viewport?.width}px): ${r.violationCount} violations, ${r.missing.length} missing screens`);
    for (const [id, s] of Object.entries(perScreen)) lines.push(`  ${id}: ${s.count} — ${s.top[0]}`);
    for (const id of r.missing) lines.push(`  MISSING ${id}: ${r.errors?.[id] ?? ""}`);
  }
  writeFileSync(resolve(OUT, "summary.json"), JSON.stringify({ runId, notRun, excluded: "admin screens (no admin TOTP in the emulator) — coverage is NOT complete", projects: summary }, null, 1));
  console.log(`\n== layout audit summary (${OUT}/summary.json)\n${lines.join("\n")}\n  excluded: admin screens\n`);
  if (notRun.length && process.env.AUDIT_PARTIAL !== "1") throw new Error(`layout audit: promised projects did not report: ${notRun.join(", ")}`);
}
