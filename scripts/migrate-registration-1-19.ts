// 1.19 registration migration (design.md 9.14.4 이행, 9.14.10 B 이행 순서). Run once per project AFTER deploying the
// 1.19 functions (which already refuse initialLogin / verifyInitialLogin / adminReissueRegistration and old links):
//   - old pending registration requests and approved ones whose link was not used -> void; the account goes back to
//     unregistered; applicants get "새 방식으로 다시 신청해 주세요"; their open credential ops are superseded
//   - initialLoginChallenges deleted
//   - users.initialLoginUntil / initialLoginFailures / currentInitialChallengeId / registrationGrantNo deleted
// Idempotent: running it again changes nothing. Logic: functions/src/accounts/registrationMigration.ts.
//
// Usage (Node 22.18+ runs .ts directly; or `npx tsx scripts/migrate-registration-1-19.ts ...`):
//   npm run build -w functions
//   node scripts/migrate-registration-1-19.ts --project epc-claims-dev [--dry-run]
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/migrate-registration-1-19.ts --project demo-epc
import { loadFunctionsModule, parseArgs, resolveProject } from "./accounts-cli.ts";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = resolveProject(args);
  const dryRun = !!args["dry-run"];
  const { migrateRegistration119 } = loadFunctionsModule(project, "accounts/registrationMigration.js");
  const r = await migrateRegistration119({ dryRun });
  const pre = dryRun ? "[dry run] " : "";
  process.stdout.write(
    `${pre}Project ${project}: voided requests ${r.voidedRequests.length}, superseded ops ${r.supersededOps.length}, ` +
      `re-apply mails ${r.notified}, deleted initial-login challenges ${r.deletedChallenges}, cleaned accounts ${r.cleanedAccounts.length}\n`,
  );
  for (const id of r.voidedRequests) process.stdout.write(`  voided   ${id}\n`);
  for (const id of r.cleanedAccounts) process.stdout.write(`  cleaned  ${id}\n`);
}

main().catch((e) => {
  process.stderr.write(`migrate-registration-1-19 failed: ${(e as Error).message}\n`);
  process.exit(1);
});
