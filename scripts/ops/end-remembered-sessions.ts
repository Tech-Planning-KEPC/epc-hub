// scripts/end-remembered-sessions: end every remembered session now (design 9.10.2 F 되돌리기 하한). For each active
// login with a live remember key it runs the D3 `all` transaction of the functions code (device end, boundary,
// signal, audit log). No Auth revocation. Dry run unless --yes.
//
//   npm run build -w functions
//   scripts/end-remembered-sessions --project <id> --operator <your email> --reason "<text>" [--yes]
//        [--confirm-project <id>]      (required with --yes for a project that is not a listed dev project)
//
// Uses the operator's ADC through firebase-admin, like the other operator scripts.
import { isDevProject, assertProjectId } from "./lib/config.ts";
import { endRememberedSessions, functionsAdapter } from "./lib/endSessions.ts";
import { randomOwner } from "./lib/lockStore.ts";
import { parseArgs, ROOT, str } from "./lib/repo.ts";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = str(args.project) ?? "";
  assertProjectId(project);
  const operator = str(args.operator) ?? process.env.OPERATOR_EMAIL ?? "";
  if (!operator) throw new Error("--operator <your Google account email> is required (kept in the audit log)");
  const reason = str(args.reason) ?? "";
  if (reason.trim().length < 5) throw new Error('--reason "<at least 5 characters>" is required');
  const yes = args.yes === true;
  if (yes && !isDevProject(ROOT, project) && str(args["confirm-project"]) !== project) {
    throw new Error(`${project} is not a dev project: repeat its id with --confirm-project ${project} to end real sessions`);
  }
  const runId = randomOwner().slice(0, 12);
  const r = await endRememberedSessions(functionsAdapter(ROOT, project), {
    nowMs: Date.now(),
    dryRun: !yes,
    operator,
    reason,
    runId,
    log: (s) => process.stdout.write(`[end-remembered-sessions] ${s}\n`),
  });
  process.stdout.write(`${yes ? "ended" : "dry run"}: ${r.selected.length} login(s) with live remember keys; ended ${r.ended.length}, failed ${r.failed.length}\n`);
  return r.failed.length ? 1 : 0;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    process.stderr.write(`ERROR: ${(e as Error).message}\n`);
    process.exit(1);
  },
);
