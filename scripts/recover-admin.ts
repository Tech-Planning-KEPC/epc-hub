// Operator recovery of the ONLY admin (design.md 9.12 운영자 복구). Use when the only admin lost the password or
// the TOTP device, or the daily check found a changed Auth email on the last admin. Refused if another admin is
// active (that admin should use the normal reset flow, 9.7). In one transaction: epoch +1, the old login is
// retired (all its sessions stop at once), status -> pending_approval, recovery record with the link HASH (24h).
// The one-time link is printed to THIS terminal only; mail is not needed (works even if mail is broken).
//
// Usage (Node 22.18+ runs .ts directly; or `npx tsx scripts/recover-admin.ts ...`):
//   npm run build -w functions
//   gcloud auth application-default login            # an account with owner rights on the project
//   node scripts/recover-admin.ts --project epc-claims-prod --operator you@kepc.org --reason "TOTP 기기 분실"
// Options:
//   --account <id>     admin account to recover (default "admin")
//   --base-url <url>   web app base URL (default https://<project>.web.app)
// Running it again makes the previous link invalid.
// The admin keeps its CURRENT login id (an id changed by an admin is never reverted); a missing loginIds reservation
// is restored (refused on conflict); only an old account without any login id gets the default (design 9.13).
import { baseUrlFor, loadFunctionsModule, operatorOf, parseArgs, printLinkBox, resolveProject } from "./accounts-cli.ts";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = resolveProject(args);
  const operator = operatorOf(args);
  const reason = typeof args.reason === "string" ? args.reason : "";
  if (reason.trim().length < 5) throw new Error('--reason "<why, 5+ chars>" is required');
  const { recoverAdmin } = loadFunctionsModule(project, "accounts/operator.js");
  const r = await recoverAdmin({
    operator,
    baseUrl: baseUrlFor(project, args),
    accountId: typeof args.account === "string" ? args.account : "admin",
    reason,
  });
  process.stdout.write(`Login id (full address, typed on the login screen): ${r.loginId}\n`);
  printLinkBox(`Operator recovery of "${r.accountId}" on ${project}: registration link`, r.link, r.expiresAt);
}

main().catch((e) => {
  process.stderr.write(`recover-admin failed: ${(e as Error).message}\n`);
  process.exit(1);
});
