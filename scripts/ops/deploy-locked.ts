// Locked deploy of Firestore rules and Functions (design 9.10.2 F). Called by scripts/deploy.sh for every non-dev
// project, and for a dev project with --locked (to exercise the mechanism in dev, H). Do not run it by hand.
//
//   node scripts/ops/deploy-locked.ts --project <id> --alias <alias> --only all|rules|functions
//        [--functions a,b] [--dev-rules-file <path>] [--dev-project <id>] [--repair-live-mismatch]
//
// A partial target (--only rules, --only functions, or --functions a,b) is refused before the lock is taken unless the
// parts not being deployed already match the new commit's record (live rules hash = prodRulesSha256; liveRelease tree =
// sourceTreeSha256 with each skipped function still serving its liveRelease revision); otherwise run the full deploy.
//
// Exit codes: 0 ok (also when only the cleanup after a verified deploy failed: WARN), 1 refused/error, 2 lock busy, 3 ownership lost, 4 verify_failed, 5 recovery still pending.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IsolatedCli, readOperatorAdc } from "./lib/cliRunner.ts";
import { actAsAccounts, assertProjectId, devProjectIds, isDevProject, JUDGMENT_ENV, REGION } from "./lib/config.ts";
import { runLockedDeploy, type DeployPlan } from "./lib/deployRunner.ts";
import { crossCheckExports, deployList, loadJudgmentConstants } from "./lib/entrypoints.ts";
import { realGcp } from "./lib/gcp.ts";
import { decodeVerifiedRelease, VERIFIED_RELEASES, type VerifiedRelease } from "./lib/liveCheck.ts";
import { dirtyFiles, headCommit, parseArgs, ROOT, str } from "./lib/repo.ts";
import { checkProdRulesSource, sha256Text } from "./lib/rulesSource.ts";
import { systemClock } from "./lib/time.ts";
import { localTreeSha256 } from "./lib/treeHash.ts";
import { floorProblems } from "./deploy-helpers.ts";

const log = (s: string) => process.stdout.write(`[deploy-locked] ${s}\n`);

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = str(args.project) ?? "";
  assertProjectId(project);
  const only = str(args.only) ?? "all";
  if (!["all", "rules", "functions"].includes(only)) throw new Error("--only must be all, rules or functions");
  const isDev = isDevProject(ROOT, project);
  const isProd = !isDev;

  const floor = floorProblems(ROOT);
  if (floor.length) throw new Error(floor.join("\n"));

  const commit = headCommit();
  if (isProd) {
    const dirty = dirtyFiles();
    if (dirty.length) throw new Error(`production deploys need a clean checkout of a verified commit; changed: ${dirty.join(", ")}`);
  }

  const functionsDir = resolve(ROOT, "functions");
  const consts = loadJudgmentConstants(functionsDir, project);
  const list = deployList(consts);
  if (isProd && !list.complete) throw new Error("NON_STAFF_ENTRYPOINTS is missing from the functions build: cannot know every function to check");
  const cross = crossCheckExports(functionsDir, consts);
  if (cross.note) log(`NOTE: ${cross.note}`);
  if (cross.problems.length) throw new Error(cross.problems.join("\n"));

  // The deployed env must carry the build constant (deploy.sh wrote it; re-check the file the CLI will read).
  const envFile = resolve(functionsDir, `.env.${project}`);
  const envText = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
  const m = new RegExp(`^\\s*(?:export\\s+)?${JUDGMENT_ENV}\\s*=\\s*(\\S+)`, "m").exec(envText);
  if (!m || m[1] !== String(consts.version)) throw new Error(`functions/.env.${project} must set ${JUDGMENT_ENV}=${consts.version}`);

  const prodSrc = readFileSync(resolve(ROOT, "firestore.rules"), "utf8");
  const rulesErr = checkProdRulesSource(prodSrc);
  if (rulesErr.length) throw new Error(rulesErr.join("\n"));
  let rulesSource: string | null = null;
  if (only !== "functions") {
    const devFile = str(args["dev-rules-file"]);
    if (devFile && !isDev) throw new Error("dev rules for a non-dev project");
    rulesSource = devFile ? readFileSync(devFile, "utf8") : prodSrc;
  }

  const local = await localTreeSha256(ROOT);
  log(`commit ${commit}, local packaging tree ${local.sha256} (${local.fileCount} files; excluded ${local.excludedFiles.join(", ") || "none"})`);

  const gcp = realGcp(ROOT, project);
  let record: VerifiedRelease;
  if (isProd) {
    const devProject = str(args["dev-project"]) ?? devProjectIds(ROOT)[0];
    if (!devProject || !isDevProject(ROOT, devProject)) throw new Error("no dev project to read verifiedReleases from");
    const dev = realGcp(ROOT, devProject);
    const r = decodeVerifiedRelease(await dev.firestore(devProject).get(`${VERIFIED_RELEASES}/${commit}`));
    if (!r) throw new Error(`${devProject} has no ${VERIFIED_RELEASES}/${commit}: run scripts/verify-session-judgment in dev first`);
    if (r.prodRulesSha256 !== sha256Text(prodSrc)) throw new Error("firestore.rules differs from the verified prodRulesSha256");
    if (r.sourceTreeSha256 !== local.sha256) throw new Error(`local packaging tree ${local.sha256} != verified ${r.sourceTreeSha256} (not reproducible)`);
    record = r;
  } else {
    const deployed = rulesSource ?? prodSrc;
    record = { sourceTreeSha256: local.sha256, devRulesSha256: sha256Text(deployed), prodRulesSha256: sha256Text(deployed), excludedFiles: local.excludedFiles };
  }

  const subset = str(args.functions)?.split(",").filter(Boolean);
  if (subset) for (const f of subset) if (!list.names.includes(f)) throw new Error(`${f} is not a known function`);
  const functions = only === "rules" ? [] : (subset ?? list.names);

  const projectNumber = await gcp.getProjectNumber(project);
  const plan: DeployPlan = {
    project,
    region: REGION,
    commit,
    rulesSource,
    functions,
    liveFunctions: list.names,
    staff: consts.staff,
    record,
    version: consts.version,
    actAs: actAsAccounts(ROOT, project, projectNumber),
    operatorEmail: await gcp.operatorEmail(),
    isProd,
    repairLiveMismatch: args["repair-live-mismatch"] === true,
  };
  const source = readOperatorAdc();
  const out = await runLockedDeploy(
    { gcp, fs: gcp.firestore(project), clock: systemClock, log, makeCli: (sa) => new IsolatedCli(ROOT, sa.uniqueId, source) },
    plan,
  );
  switch (out.kind) {
    case "ok":
      if (out.cleanupFailure) {
        log(`WARN: deployed and verified (settings/liveRelease written), but cleanup did not finish: ${out.cleanupFailure}`);
        log(`WARN: the ops lock (owner ${out.owner}) is left to expire; the next locked run recovers it and removes the run account`);
      }
      log("done");
      return 0;
    case "busy":
      log(`ops lock busy: ${out.reason}`);
      return 2;
    case "refused":
      log(`refused: ${out.reason}`);
      return 1;
    case "lost":
      log(`WARN: ownership lost (${out.reason}); nothing more was written. The next owner's recovery checks take over.`);
      return 3;
    case "verify_failed":
      log(`WARN: verify_failed (settled: ${out.settled}): ${out.reason}`);
      log(`Only scripts/deploy.sh may take over. After checking, a stuck lock can be released with: scripts/ops-lock release --project ${project} --owner ${out.owner}`);
      return 4;
    case "recovery_pending":
      log(`recovery not finished: ${out.reason}`);
      return 5;
  }
}

main().then(
  (code) => process.exit(code ?? 0),
  (e) => {
    process.stderr.write(`ERROR: ${(e as Error).message}\n`);
    process.exit(1);
  },
);
