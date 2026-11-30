// First mail sender setup by the operator (design.md 17.4 G3, 7.2). Records settings/mail.active =
// { fromAddress, fromName, smtpUser, secretVersion } and bumps settings/mail.version by 1, with an audit entry.
// Use it once at setup (the admin sender-change screen needs a working sender, so it cannot do the first one),
// or later to recover when mail is completely broken. Normal changes go through /admin/mail.
//
// Steps:
//   1. Store the 16-character Gmail app password as a NEW secret version, typed in YOUR terminal only
//      (never paste it into a chat):
//        firebase functions:secrets:set GMAIL_APP_PASSWORD --project epc-claims-dev
//      or
//        printf '%s' 'xxxx xxxx xxxx xxxx' | gcloud secrets versions add GMAIL_APP_PASSWORD --data-file=- --project epc-claims-dev
//      Note the version number it prints (or: gcloud secrets versions list GMAIL_APP_PASSWORD --project ...).
//   2. Build the functions (this script runs the same validation code they use):
//        npm run build -w functions
//   3. Record the sender (Application Default Credentials: gcloud auth application-default login):
//        node scripts/init-mail-sender.ts --project epc-claims-dev \
//          --from tech-planning@kepc.org --name "임마누엘장로교회 지출청구" \
//          --smtp-user tech-planning@kepc.org --secret-version 1 [--operator you@kepc.org]
//      Emulator:
//        FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/init-mail-sender.ts --project demo-epc ... --skip-secret-check
//   4. Send a test mail (17.4 G5) and check it arrives.
//
// Options:
//   --project <id>          Firebase project (else GOOGLE_CLOUD_PROJECT / .firebaserc "dev")
//   --from <addr>           From address; must be @kepc.org (the mailbox or its registered send-as alias)
//   --name <text>           From display name
//   --smtp-user <addr>      SMTP login account; must be @kepc.org
//   --secret-version <n>    numeric GMAIL_APP_PASSWORD version (never "latest")
//   --operator <email>      who ran it (audit log; else OPERATOR_EMAIL)
//   --skip-secret-check     do not read the secret version first (default: it is read to prove it exists;
//                           its value is never printed)
// Refused: non-kepc.org addresses, a missing name, a non-numeric version, or an unreadable secret version.
import { loadFunctionsModule, parseArgs, resolveProject } from "./accounts-cli.ts";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = resolveProject(args);
  const s = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
  const { initMailSender } = loadFunctionsModule(project, "mail/initSender.js");
  const target = process.env.FIRESTORE_EMULATOR_HOST ? `emulator ${process.env.FIRESTORE_EMULATOR_HOST}` : "REAL project";
  console.log(`Firestore: ${target} (${project})`);
  const r = await initMailSender({
    fromAddress: s("from"),
    fromName: s("name"),
    smtpUser: s("smtp-user"),
    secretVersion: s("secret-version"),
    operator: s("operator") || process.env.OPERATOR_EMAIL || undefined,
    checkSecret: !args["skip-secret-check"],
  });
  console.log(
    `settings/mail.active set (version ${r.version}): from "${r.active.fromName}" <${r.active.fromAddress}>, ` +
      `smtp ${r.active.smtpUser}, secret version ${r.active.secretVersion}` +
      (r.previous ? `; previous kept: <${r.previous.fromAddress}> v${r.previous.secretVersion}` : "") +
      (r.clearedPending ? "; a pending admin change was cleared" : ""),
  );
  console.log("Next: send a test mail (design 17.4 G5).");
}

main().catch((e) => {
  process.stderr.write(`init-mail-sender failed: ${(e as Error).message}\n`);
  process.exit(1);
});
