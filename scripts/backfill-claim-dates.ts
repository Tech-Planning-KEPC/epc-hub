// Claim date backfill for the my-claims list (design.md 10.3 내 청구 목록 조회: "submittedAt이 없는 옛 청구는
// firstSubmittedAt으로, 끝난 청구의 closedAt이 없으면 마지막 상태 변경 시각으로 이관 작업이 채운 뒤 배포한다").
// Run it on each project BEFORE deploying 1.16 (and again right before, to pick up anything closed meanwhile).
//
// Runs the SAME code as the Cloud Functions (functions/lib/claimant/list.js), so build first:
//   npm run build -w functions
// Usage (Node 22.18+ runs .ts directly):
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/backfill-claim-dates.ts --project demo-epc [--dry-run]
//   node scripts/backfill-claim-dates.ts --project epc-claims-dev [--dry-run] [--start-after <claimId>] [--max-claims N] [--verbose]
// What it does, per claim:
//   - submittedAt missing -> firstSubmittedAt (claims with neither are only reported).
//   - deposited/cancelled without closedAt -> the latest event that moved the claim to that status (else the latest
//     status-changing event, else cancelled.at, else updatedAt).
// Idempotent: claims already filled are skipped, so re-running reports 0 changes. Each write is guarded by the
// claim's update time; a claim changed during the run is listed as a conflict (re-run to pick it up).
// --dry-run reads and reports counts without writing.
// A project that does not look like dev needs --project given explicitly AND --i-know-this-is-not-dev.
import { loadFunctionsModule, parseArgs, resolveProject } from "./accounts-cli.ts";

const DEV_PROJECT = /^(demo-.*|.*-dev)$/;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = resolveProject(args);
  const emulator = !!process.env.FIRESTORE_EMULATOR_HOST;
  const explicit = typeof args.project === "string";
  if (!emulator && !DEV_PROJECT.test(project) && !(explicit && args["i-know-this-is-not-dev"])) {
    throw new Error(`${project} does not look like a dev project; pass --project ${project} --i-know-this-is-not-dev to run it there`);
  }
  if (!process.env.FIREBASE_CONFIG) process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: project });
  const m = loadFunctionsModule(project, "claimant/list.js");
  const dryRun = !!args["dry-run"];
  const log = args.verbose ? (s: string) => process.stdout.write(`  ${s}\n`) : undefined;
  process.stdout.write(
    `Project ${project} (${emulator ? `emulator ${process.env.FIRESTORE_EMULATOR_HOST}` : "REAL project"})${dryRun ? " DRY RUN" : ""}\n`,
  );

  const r = await m.backfillClaimDates({
    dryRun,
    startAfter: typeof args["start-after"] === "string" ? args["start-after"] : undefined,
    maxClaims: typeof args["max-claims"] === "string" ? Number(args["max-claims"]) : undefined,
    log,
  });
  process.stdout.write(
    `${dryRun ? "would fill" : "filled"}: submittedAt ${r.submittedAtFilled}, closedAt ${r.closedAtFilled} ` +
      `(scanned ${r.scanned}, no submit time ${r.noSubmitTime.length}, conflicts ${r.conflicts.length}, last id ${r.lastId ?? "-"})\n`,
  );
  for (const id of r.noSubmitTime) process.stdout.write(`  NO SUBMIT TIME ${id}\n`);
  for (const id of r.conflicts) process.stdout.write(`  CONFLICT ${id}\n`);
  if (r.conflicts.length || r.noSubmitTime.length) process.exitCode = 2;
}

main().catch((e) => {
  process.stderr.write(`backfill-claim-dates failed: ${(e as Error).message}\n`);
  process.exit(1);
});
