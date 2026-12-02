// Dev only (design 9.10.1 B, Q47; 22nd review I7): turn admin TOTP off in a listed dev project, or turn it back on.
//   off    : set ADMIN_TOTP=off in functions/.env.<project> and run scripts/deploy.sh dev (rules AND functions). This
//            then checks the DEPLOYED pair (Firestore rules == dev rules built from firestore.rules, deployed function
//            env has ADMIN_TOTP=off), removes every second factor from each active admin login and marks it mfa:"off".
//   revert : remove ADMIN_TOTP=off from functions/.env.<project>, run scripts/deploy.sh dev (rules AND functions),
//            then run this with --revert. It checks the deployed Firestore rules equal this repository's
//            firestore.rules (whitespace-normalized) and the deployed function env has no ADMIN_TOTP=off, clears mfa,
//            and the admin re-enrols TOTP through scripts/recover-admin.ts.
// Refused for any project not on DEV_PROJECT_IDS (functions/src/lib/env.ts). Progress is kept in ops/devAdminMfa:
// an interrupted run continues where it stopped; running it again is safe.
//
// Usage:
//   npm run build -w functions
//   node scripts/dev-admin-mfa-off.ts --project epc-claims-dev --operator you@kepc.org [--revert]
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadFunctionsModule, operatorOf, parseArgs, resolveProject, ROOT } from "./accounts-cli.ts";

function envSetting(project: string, key: string): string | null {
  const file = resolve(ROOT, `functions/.env.${project}`);
  if (!existsSync(file)) return null;
  const line = readFileSync(file, "utf8").split("\n").find((l) => l.trim().startsWith(`${key}=`));
  return line ? line.split("=")[1].trim() : null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = resolveProject(args);
  const operator = operatorOf(args);
  const revert = args.revert === true;
  const { DEV_PROJECT_IDS } = loadFunctionsModule(project, "lib/env.js");
  if (!DEV_PROJECT_IDS.includes(project)) throw new Error(`refused: ${project} is not a listed dev project`);
  const setting = envSetting(project, "ADMIN_TOTP");
  if (!revert && setting !== "off") throw new Error(`functions/.env.${project} must have ADMIN_TOTP=off (and be deployed) first`);
  if (revert && setting === "off") throw new Error(`remove ADMIN_TOTP=off from functions/.env.${project} and deploy first`);
  const { devAdminMfa } = loadFunctionsModule(project, "accounts/devMfa.js");
  const canonicalRules = readFileSync(resolve(ROOT, "firestore.rules"), "utf8");
  const r = await devAdminMfa({ mode: revert ? "revert" : "off", operator, canonicalRules });
  process.stdout.write(`${r.mode} on ${r.project} (run ${r.runId}${r.resumed ? ", resumed" : ""})\n`);
  for (const a of r.admins) {
    process.stdout.write(`  ${a.accountId}: second factors ${a.factorsBefore} -> ${a.factorsAfter}, mfa=${a.mfa ?? "(none)"}\n`);
  }
  const bad = r.admins.filter((a) => (revert ? a.mfa !== null : a.factorsAfter !== 0 || a.mfa !== "off"));
  if (bad.length) throw new Error(`end state not reached for: ${bad.map((a) => a.accountId).join(", ")} (run again)`);
  if (revert) process.stdout.write("Next: re-enrol TOTP with scripts/recover-admin.ts.\n");
}

main().catch((e) => {
  process.stderr.write(`dev-admin-mfa-off failed: ${(e as Error).message}\n`);
  process.exit(1);
});
