// scripts/verify-live-judgment: READ-ONLY check of what serves requests in a project (design 9.10.2 F 2).
//
//   scripts/verify-live-judgment --project <id> --commit <40-hex> [--download] [--dev-project <id>] [--json]
//
// Reads the dev project's verifiedReleases/{commit} and checks in --project:
//   - the active rules release (cloud.firestore) source hash == prodRulesSha256
//   - every STAFF_ENTRYPOINTS function ACTIVE; all traffic-receiving revisions carry SESSION_JUDGMENT_VERSION >= floor
//   - the function's own revision (serviceConfig.revision) gets 100% of the traffic; no other revision has traffic or tags
//   - no Functions / Cloud Run operation in progress
//   - default: serving revisions and rules release exactly equal settings/liveRelease (which must exist and be this commit)
//   - --download: the uploaded source bundles' tree hash == sourceTreeSha256 (only right after a deploy; bundles expire)
// Writes nothing. Exit 0 = pass, 1 = fail.
import { resolve } from "node:path";
import { devProjectIds, isDevProject, MIN_SESSION_JUDGMENT_VERSION, REGION, assertProjectId } from "./lib/config.ts";
import { deployList, loadJudgmentConstants } from "./lib/entrypoints.ts";
import { realGcp } from "./lib/gcp.ts";
import { decodeLiveRelease, decodeVerifiedRelease, liveCheck, VERIFIED_RELEASES } from "./lib/liveCheck.ts";
import { LIVE_RELEASE_PATH } from "./lib/lockStore.ts";
import { assertCommitId, parseArgs, ROOT, str } from "./lib/repo.ts";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = str(args.project) ?? "";
  assertProjectId(project);
  const commit = str(args.commit) ?? "";
  assertCommitId(commit);
  const devProject = str(args["dev-project"]) ?? devProjectIds(ROOT)[0];
  if (!devProject || !isDevProject(ROOT, devProject)) throw new Error("no dev project to read verifiedReleases from");
  const consts = loadJudgmentConstants(resolve(ROOT, "functions"), project);
  const list = deployList(consts);

  const dev = realGcp(ROOT, devProject);
  const record = decodeVerifiedRelease(await dev.firestore(devProject).get(`${VERIFIED_RELEASES}/${commit}`));
  if (!record) throw new Error(`${devProject} has no ${VERIFIED_RELEASES}/${commit}`);
  const gcp = realGcp(ROOT, project);
  const download = args.download === true;
  const liveRelease = download ? null : decodeLiveRelease(await gcp.firestore(project).get(LIVE_RELEASE_PATH));
  const r = await liveCheck({
    gcp,
    project,
    region: REGION,
    commit,
    record,
    staff: consts.staff,
    others: list.complete ? list.names : [],
    floor: MIN_SESSION_JUDGMENT_VERSION,
    mode: download ? "download" : "liveRelease",
    liveRelease,
  });
  if (args.json === true) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
  else {
    process.stdout.write(`${r.ok ? "PASS" : "FAIL"} verify-live-judgment ${project} @ ${commit}\n`);
    for (const p of r.problems) process.stdout.write(`  - ${p}\n`);
  }
  return r.ok ? 0 : 1;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    process.stderr.write(`ERROR: ${(e as Error).message}\n`);
    process.exit(1);
  },
);
