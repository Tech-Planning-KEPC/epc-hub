// Create the seed position accounts (design.md 9.1 시드 계정, 17.3 A11): one `unregistered` users doc per
// account_id in the seed CSV (17 chair + 55 dept) plus `finance`, through the same code path as
// adminBulkCreateAccounts (accounts/create.ensureAccounts). Existing accounts are left alone, so it can be re-run.
// No Auth users are created (logins are made at registration, 9.11). Each new account gets its default login id
// tech-planning+{account code}@kepc.org and the loginIds reservation in the same transaction (9.13); a default id
// already held by another account is reported as a conflict. Initial password = the account code (9.2).
// The first admin is NOT created here: use scripts/bootstrap-admin.ts (9.1, no initial-password admin).
//
// Usage (Node 22.18+ runs .ts directly; or `npx tsx scripts/create-accounts.ts ...`):
//   npm run build -w functions
//   node scripts/create-accounts.ts --project epc-claims-dev [--csv seed/account-codes.csv] [--dry-run]
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/create-accounts.ts --project demo-epc
// Source: seed/private/account-codes.private.csv if present, else seed/account-codes.csv (account ids are the
// same in both).
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT, loadFunctionsModule, parseArgs, resolveProject } from "./accounts-cli.ts";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = resolveProject(args);
  const priv = resolve(ROOT, "seed/private/account-codes.private.csv");
  const csvPath = typeof args.csv === "string" ? resolve(args.csv) : existsSync(priv) ? priv : resolve(ROOT, "seed/account-codes.csv");
  const { specsFromCsv, ensureAccounts } = loadFunctionsModule(project, "accounts/create.js");
  const specs = specsFromCsv(readFileSync(csvPath, "utf8"));
  const counts = specs.reduce((m: Record<string, number>, s: { accountType: string }) => ((m[s.accountType] = (m[s.accountType] ?? 0) + 1), m), {});
  process.stdout.write(`Project ${project}, source ${csvPath}: ${specs.length} accounts ${JSON.stringify(counts)}\n`);
  if (args["dry-run"]) {
    const { defaultLoginId } = loadFunctionsModule(project, "accounts/loginIds.js");
    for (const s of specs) process.stdout.write(`  ${s.accountId}\t${defaultLoginId(s.accountId)}\t${s.accountType}\t${s.scopeCode ?? "-"}\t${s.label}\n`);
    return;
  }
  const r = await ensureAccounts(specs, "system");
  process.stdout.write(`created ${r.created.length}, already there ${r.existing.length}, conflicts ${r.conflicts.length}\n`);
  for (const c of r.conflicts) process.stdout.write(`  CONFLICT ${c.accountId}: ${c.reason}\n`);
  if (r.conflicts.length) process.exitCode = 2;
}

main().catch((e) => {
  process.stderr.write(`create-accounts failed: ${(e as Error).message}\n`);
  process.exit(1);
});
