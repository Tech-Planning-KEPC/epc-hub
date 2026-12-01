// Fingerprint version backfill dh1 -> dh2 (design.md 6.11 지문 버전 이관: 채우기, 완료 판정). DEV ONLY for now.
//
// Runs the SAME code as the Cloud Functions (functions/lib/duplicates/fpMigrate.js), so build first:
//   npm run build -w functions
// Usage (Node 22.18+ runs .ts directly):
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:9199 \
//     node scripts/backfill-dh2.ts --project demo-epc --bucket demo-epc.appspot.com [--reconcile] [--repair]
//   node scripts/backfill-dh2.ts --project epc-claims-dev --bucket <bucket> [--start-after <claimId>] [--max-claims N]
// Steps:
//   1. backfill (default): for every claim file with dh1 fingerprints but no dh2, build dh2 from the stored copy
//      (legacy photos: input source "resaved"), then re-sync that claim's index members in every written version.
//      Idempotent: files already done are skipped; re-running continues where it stopped. Failures are listed
//      (also in fingerprintMigration/dh2.backfill).
//   2. --reconcile: compare (file, page, generation, status) between the dh1 and dh2 indexes; --repair recomputes
//      and re-syncs claims that differ. Repeat until "match: true". The result is stored in
//      fingerprintMigration/dh2.reconcile; until it matches, dh2-only search results are shown as partial.
//   --reconcile-only skips step 1.
// This script NEVER changes settings/fingerprints (which versions are searched/written). Switching search to dh2
// and stopping dh1 writes 90 days later are separate operator steps (6.11 전환과 되돌리기).
import { loadFunctionsModule, parseArgs, resolveProject } from "./accounts-cli.ts";

const DEV_PROJECT = /^(demo-.*|.*-dev)$/;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = resolveProject(args);
  const emulator = !!process.env.FIRESTORE_EMULATOR_HOST;
  if (!emulator && !DEV_PROJECT.test(project) && !args["i-know-this-is-not-dev"]) {
    throw new Error(`${project} does not look like a dev project; this script is dev-only for now`);
  }
  const bucket = typeof args.bucket === "string" ? args.bucket : process.env.FIREBASE_STORAGE_BUCKET;
  if (!bucket) throw new Error("Give --bucket <name> (or FIREBASE_STORAGE_BUCKET)");
  if (!process.env.FIREBASE_CONFIG) process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: project, storageBucket: bucket });
  const m = loadFunctionsModule(project, "duplicates/fpMigrate.js");
  const log = args.verbose ? (s: string) => process.stdout.write(`  ${s}\n`) : undefined;
  process.stdout.write(`Project ${project} (${emulator ? `emulator ${process.env.FIRESTORE_EMULATOR_HOST}` : "REAL project"}), bucket ${bucket}\n`);

  if (!args["reconcile-only"]) {
    const r = await m.backfillFingerprintVersion({
      target: "dh2",
      base: "dh1",
      startAfter: typeof args["start-after"] === "string" ? args["start-after"] : undefined,
      maxClaims: typeof args["max-claims"] === "string" ? Number(args["max-claims"]) : undefined,
      log,
    });
    process.stdout.write(`backfill: claims ${r.claims}, files done ${r.filesDone}, already done ${r.filesSkipped}, failed ${r.failed.length}, last claim ${r.lastClaimId ?? "-"}\n`);
    for (const f of r.failed) process.stdout.write(`  FAILED ${f}\n`);
    if (r.failed.length) process.exitCode = 2;
  }
  if (args.reconcile || args["reconcile-only"]) {
    const r = await m.reconcileFingerprintVersions({ a: "dh1", b: "dh2", repair: !!args.repair, log });
    process.stdout.write(
      `reconcile: match ${r.match}, claims ${r.claims}, files ${r.files}, elements dh1 ${r.elements.dh1} / dh2 ${r.elements.dh2}, mismatches ${r.mismatchCount}, repaired claims ${r.repairedClaims}\n`,
    );
    for (const x of r.mismatches) process.stdout.write(`  ${x}\n`);
    if (!r.match) process.exitCode = 3;
  }
}

main().catch((e) => {
  process.stderr.write(`backfill-dh2 failed: ${(e as Error).message}\n`);
  process.exit(1);
});
