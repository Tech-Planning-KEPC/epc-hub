// First admin install (design.md 9.1, 17.3 A11). Creates users/admin as `pending_approval` and prints a one-time
// registration link to THIS terminal (no mail). The admin opens it, sets a password and enrolls TOTP (9.11 2-1).
// Refused if any active admin exists. Running it again before the link is used replaces the link.
// The account and its login id reservation (default tech-planning+admin@kepc.org, design 9.13) are created in ONE
// transaction; a rerun checks that the same account still holds the same reservation (restores it if missing).
//
// Usage (Node 22.18+ runs .ts directly; or `npx tsx scripts/bootstrap-admin.ts ...`):
//   npm run build -w functions
//   gcloud auth application-default login            # an account with owner rights on the project
//   node scripts/bootstrap-admin.ts --project epc-claims-dev --operator you@kepc.org [--name "홍길동"]
//   # emulator:
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/bootstrap-admin.ts --project demo-epc --operator me@x
// Options:
//   --account <id>     admin account id (default "admin")
//   --name <name>      holder name to show until the admin edits it
//   --base-url <url>   web app base URL (default https://<project>.web.app)
import { baseUrlFor, loadFunctionsModule, operatorOf, parseArgs, printLinkBox, resolveProject } from "./accounts-cli.ts";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = resolveProject(args);
  const operator = operatorOf(args);
  const { bootstrapAdmin } = loadFunctionsModule(project, "accounts/operator.js");
  const r = await bootstrapAdmin({
    operator,
    baseUrl: baseUrlFor(project, args),
    holderName: typeof args.name === "string" ? args.name : undefined,
    accountId: typeof args.account === "string" ? args.account : undefined,
  });
  process.stdout.write(`Login id (full address, typed on the login screen): ${r.loginId}\n`);
  printLinkBox(`First admin "${r.accountId}" on ${project}: registration link`, r.link, r.expiresAt);
}

main().catch((e) => {
  process.stderr.write(`bootstrap-admin failed: ${(e as Error).message}\n`);
  process.exit(1);
});
