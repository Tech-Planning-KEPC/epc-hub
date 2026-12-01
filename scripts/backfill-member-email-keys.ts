// claimantEmailKey backfill for receiptMetaKeys/{date_amount}/members (design.md 6.10 구성원 문서에 청구자 이메일
// 키 추가). DEV ONLY for now.
//
// Runs the SAME code as the Cloud Functions (functions/lib/duplicates/ownBackfill.js), so build first:
//   npm run build -w functions
// Usage (Node 22.18+ runs .ts directly):
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/backfill-member-email-keys.ts --project demo-epc [--reconcile]
//   node scripts/backfill-member-email-keys.ts --project epc-claims-dev [--start-after <metaKey>] [--max-keys N]
// Steps:
//   1. backfill (default): every member without the key (or with a key different from its claim's) gets the claim's
//      claimantEmailKey by a guarded update of that one field. Summary docs (activeCount, merchantCounts, version)
//      are not touched. Idempotent: re-running skips members already done.
//   2. --reconcile: every member has a key equal to its claim's key (members created or changed during the
//      backfill are read again). Repeat steps 1-2 until "match: true". Stored in ownDupMigration/memberEmailKeys.
//   --reconcile-only skips step 1.
// This script NEVER changes settings/features.ownDuplicateCheck. Turning the gate on (after match: true and the
// members index claimantEmailKey + status + registeredAt is READY) is a separate operator step.
// A project that does not look like dev is refused unless --project is given explicitly AND
// --i-know-this-is-not-dev is passed.
import { loadFunctionsModule, parseArgs, resolveProject } from "./accounts-cli.ts";

const DEV_PROJECT = /^(demo-.*|.*-dev)$/;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = resolveProject(args);
  const emulator = !!process.env.FIRESTORE_EMULATOR_HOST;
  const explicit = typeof args.project === "string";
  if (!emulator && !DEV_PROJECT.test(project) && !(explicit && args["i-know-this-is-not-dev"])) {
    throw new Error(`${project} does not look like a dev project; this script is dev-only for now`);
  }
  if (!process.env.FIREBASE_CONFIG) process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: project });
  const m = loadFunctionsModule(project, "duplicates/ownBackfill.js");
  const log = args.verbose ? (s: string) => process.stdout.write(`  ${s}\n`) : undefined;
  process.stdout.write(`Project ${project} (${emulator ? `emulator ${process.env.FIRESTORE_EMULATOR_HOST}` : "REAL project"})\n`);

  if (!args["reconcile-only"]) {
    const r = await m.backfillMemberEmailKeys({
      startAfter: typeof args["start-after"] === "string" ? args["start-after"] : undefined,
      maxKeys: typeof args["max-keys"] === "string" ? Number(args["max-keys"]) : undefined,
      log,
    });
    process.stdout.write(
      `backfill: keys ${r.keys}, members ${r.members}, updated ${r.updated}, already done ${r.alreadyDone}, failed ${r.failed.length}, last key ${r.lastKey ?? "-"}\n`,
    );
    for (const f of r.failed) process.stdout.write(`  FAILED ${f}\n`);
    if (r.failed.length) process.exitCode = 2;
  }
  if (args.reconcile || args["reconcile-only"]) {
    const r = await m.reconcileMemberEmailKeys({ log });
    process.stdout.write(
      `reconcile: match ${r.match}, keys ${r.keys}, members ${r.members}, missing ${r.missing}, mismatched ${r.mismatched}, claim missing ${r.claimMissing}\n`,
    );
    for (const x of r.samples) process.stdout.write(`  ${x}\n`);
    if (!r.match) process.exitCode = 3;
  }
}

main().catch((e) => {
  process.stderr.write(`backfill-member-email-keys failed: ${(e as Error).message}\n`);
  process.exit(1);
});
