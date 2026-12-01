// Dev migration of existing accounts to email-style login ids (design.md 9.13 기존 계정 이관). DEV PROJECT ONLY:
// production is created with the new rules from the start and has nothing to migrate.
// For every users doc, one transaction each:
//   - no loginId           -> default tech-planning+{account code}@kepc.org, loginIdVersion 1, kind temporary,
//                             registrationGrantNo 1, and the loginIds/{sha256} reservation
//   - loginId, no reservation -> the reservation is restored (the id itself is never overwritten)
//   - the id is validly held by ANOTHER account -> reported as a conflict and skipped
// Notify emails are not touched. Running it again gives the same result (idempotent).
// There is no compatibility period for logging in with the bare account code: once this is done and the functions
// are deployed, only the full address works. Tell the dev testers their new login ids.
//
// Usage (Node 22.18+ runs .ts directly; or `npx tsx scripts/migrate-login-ids.ts ...`):
//   npm run build -w functions
//   node scripts/migrate-login-ids.ts --project epc-claims-dev [--dry-run]
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/migrate-login-ids.ts --project demo-epc
import { loadFunctionsModule, parseArgs, resolveProject } from "./accounts-cli.ts";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = resolveProject(args);
  if (/prod/i.test(project) && !args["i-know-this-is-not-dev"]) {
    throw new Error(`${project} looks like a production project; this migration is for the dev project only.`);
  }
  const dryRun = !!args["dry-run"];
  const { migrateLoginIds } = loadFunctionsModule(project, "accounts/loginIds.js");
  const r = await migrateLoginIds({ dryRun });
  const pre = dryRun ? "[dry run] " : "";
  process.stdout.write(
    `${pre}Project ${project}: filled ${r.filled.length}, reservation restored ${r.restored.length}, unchanged ${r.unchanged.length}, conflicts ${r.conflicts.length}\n`,
  );
  for (const id of r.filled) process.stdout.write(`  filled   ${id}\n`);
  for (const id of r.restored) process.stdout.write(`  restored ${id}\n`);
  for (const c of r.conflicts) process.stdout.write(`  CONFLICT ${c.accountId}: ${c.loginId} is held by ${c.heldBy} (skipped)\n`);
  if (r.conflicts.length) process.exitCode = 2;
}

main().catch((e) => {
  process.stderr.write(`migrate-login-ids failed: ${(e as Error).message}\n`);
  process.exit(1);
});
