// scripts/open-remember-device: the only way to turn settings/features.rememberDevice "on" (design 9.10.2 F 3).
//
//   scripts/open-remember-device --project <id> --commit <40-hex> [--dev-project <id>] [--dev-skip-live]
//
// Takes the ops lock (refused while verify_failed), requires settings/liveRelease, runs the read-only live check
// against it (same checks as scripts/verify-live-judgment), then writes rememberDevice = "on" (and
// rememberDeviceOpenedAt the first time) in a fenced transaction and releases the lock.
// --dev-skip-live is accepted only for a listed dev project (dev deploys normally run without the lock/liveRelease).
import { resolve } from "node:path";
import { assertProjectId, devProjectIds, isDevProject, REGION } from "./lib/config.ts";
import { deployList, loadJudgmentConstants } from "./lib/entrypoints.ts";
import { realGcp } from "./lib/gcp.ts";
import { decodeVerifiedRelease, VERIFIED_RELEASES } from "./lib/liveCheck.ts";
import { openRememberDevice } from "./lib/openSwitch.ts";
import { assertCommitId, parseArgs, ROOT, str } from "./lib/repo.ts";
import { systemClock } from "./lib/time.ts";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = str(args.project) ?? "";
  assertProjectId(project);
  const commit = str(args.commit) ?? "";
  assertCommitId(commit);
  const devSkipLive = args["dev-skip-live"] === true;
  if (devSkipLive && !isDevProject(ROOT, project)) throw new Error("--dev-skip-live is only for a listed dev project");
  const devProject = str(args["dev-project"]) ?? devProjectIds(ROOT)[0];
  if (!devProject || !isDevProject(ROOT, devProject)) throw new Error("no dev project to read verifiedReleases from");
  const consts = loadJudgmentConstants(resolve(ROOT, "functions"), project);
  const list = deployList(consts);
  const record = decodeVerifiedRelease(await realGcp(ROOT, devProject).firestore(devProject).get(`${VERIFIED_RELEASES}/${commit}`));
  if (!record && !devSkipLive) throw new Error(`${devProject} has no ${VERIFIED_RELEASES}/${commit}`);
  const gcp = realGcp(ROOT, project);
  const log = (s: string) => process.stdout.write(`[open-remember-device] ${s}\n`);
  const out = await openRememberDevice(
    { gcp, fs: gcp.firestore(project), clock: systemClock, log },
    {
      project,
      region: REGION,
      commit,
      record: record ?? { sourceTreeSha256: "", devRulesSha256: "", prodRulesSha256: "", excludedFiles: [] },
      staff: consts.staff,
      others: list.complete ? list.names : [],
      devSkipLive,
    },
  );
  if (out.kind === "ok") {
    log(`rememberDevice = on${out.firstOpen ? " (first open: rememberDeviceOpenedAt written)" : ""}`);
    return 0;
  }
  log(`${out.kind}: ${out.reason}`);
  return out.kind === "busy" ? 2 : out.kind === "lost" ? 3 : out.kind === "recovery_pending" ? 5 : 1;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    process.stderr.write(`ERROR: ${(e as Error).message}\n`);
    process.exit(1);
  },
);
