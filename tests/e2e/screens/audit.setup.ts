// Global setup of the layout audit: the usual emulator readiness wait, plus a run id so the teardown only
// counts reports written by this run.
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import e2eSetup from "../setup/global-setup";
import { OUT } from "./audit-lib";

export default async function auditSetup() {
  await e2eSetup();
  mkdirSync(OUT, { recursive: true });
  // Old per-project reports and screenshots would hide a project that did not run this time.
  for (const f of ["shots", "summary.json"]) rmSync(resolve(OUT, f), { recursive: true, force: true });
  for (const f of readdirSync(OUT)) if (/^report-.*\.json$/.test(f)) rmSync(resolve(OUT, f));
  process.env.AUDIT_RUN_ID = String(Date.now());
}
