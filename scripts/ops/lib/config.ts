// Fixed settings of the 1.26 ops tooling (design 9.10.2 F). The role lists are the starting set; the design says the
// exact list is confirmed by a dev deploy (a missing role only makes the run end as verify_failed, never widens access).
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

export const REGION = "us-west1"; // functions/src/shared/constants.ts REGION

/** Env var the deployed functions carry; deploy.sh copies the build constant into functions/.env.<projectId>. */
export const JUDGMENT_ENV = "SESSION_JUDGMENT_VERSION";
/** Rollback floor: the first version that has the C judgment (9.10.2 F 되돌리기 하한). */
export const MIN_SESSION_JUDGMENT_VERSION = 1;

/** Project-level roles given to the per-run account for a Firestore rules target. */
export const RULES_TARGET_ROLES = ["roles/firebaserules.admin", "roles/serviceusage.serviceUsageConsumer"];

/** Project-level roles given to the per-run account for one 2nd-gen function deploy through the Firebase CLI. */
export const FUNCTION_TARGET_ROLES = [
  "roles/cloudfunctions.developer",
  "roles/run.admin", // run.services.setIamPolicy for invoker bindings
  "roles/artifactregistry.repoAdmin", // CLI sets the cleanup policy on gcf-artifacts
  "roles/cloudscheduler.admin",
  "roles/pubsub.editor",
  "roles/eventarc.developer",
  "roles/cloudtasks.queueAdmin",
  "roles/secretmanager.viewer",
  "roles/serviceusage.serviceUsageConsumer",
  "roles/serviceusage.serviceUsageViewer",
  "roles/firebase.viewer",
];

/** Permissions checked as the run account (testIamPermissions) before a target starts. */
export const RULES_TARGET_PERMISSIONS = ["firebaserules.rulesets.create", "firebaserules.releases.update"];
export const FUNCTION_TARGET_PERMISSIONS = ["cloudfunctions.functions.update", "cloudfunctions.functions.create", "run.services.setIamPolicy"];

/**
 * Service accounts the run account must be able to act as (function runtime accounts from
 * functions/src/lib/serviceAccounts.ts, plus the Compute default account used by Cloud Build for 2nd gen).
 */
export function actAsAccounts(root: string, project: string, projectNumber: string): string[] {
  const out = new Set<string>([`${projectNumber}-compute@developer.gserviceaccount.com`]);
  const file = resolve(root, "functions/src/lib/serviceAccounts.ts");
  if (existsSync(file)) {
    for (const m of readFileSync(file, "utf8").matchAll(/\bsa\("([a-z][a-z0-9-]{4,28}[a-z0-9])"\)/g)) out.add(`${m[1]}@${project}.iam.gserviceaccount.com`);
  }
  return [...out];
}

/**
 * Dev project ids: the compiled functions/lib/lib/env.js DEV_PROJECT_IDS (what deploy.sh's isDevProject uses), else
 * the source functions/src/lib/env.ts.
 */
export function devProjectIds(root: string): string[] {
  const compiled = resolve(root, "functions/lib/lib/env.js");
  if (existsSync(compiled)) {
    const ids = createRequire(compiled)(compiled).DEV_PROJECT_IDS;
    if (Array.isArray(ids)) return ids.map(String);
  }
  const file = resolve(root, "functions/src/lib/env.ts");
  const m = /DEV_PROJECT_IDS[^=]*=\s*\[([^\]]*)\]/.exec(readFileSync(file, "utf8"));
  if (!m) throw new Error("DEV_PROJECT_IDS not found in functions/src/lib/env.ts");
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

export const isDevProject = (root: string, project: string) => devProjectIds(root).includes(project);

export function assertProjectId(p: string) {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(p)) throw new Error(`'${p}' is not a project id`);
}
