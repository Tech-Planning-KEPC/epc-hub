// Shared helpers for the accounts operator scripts (bootstrap-admin, recover-admin, create-accounts, migrate-login-ids).
// The scripts run the SAME code as the Cloud Functions: they load the compiled functions (functions/lib), so
// build first:  npm run build -w functions
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else out[key] = true;
  }
  return out;
}

/** --project, else GOOGLE_CLOUD_PROJECT / GCLOUD_PROJECT, else the "dev" alias in .firebaserc. */
export function resolveProject(args: Record<string, string | true>): string {
  const fromArg = typeof args.project === "string" ? args.project : undefined;
  const fromEnv = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
  let fromRc: string | undefined;
  const rc = resolve(ROOT, ".firebaserc");
  if (existsSync(rc)) fromRc = JSON.parse(readFileSync(rc, "utf8")).projects?.dev;
  const p = fromArg || fromEnv || fromRc;
  if (!p) throw new Error("Project unknown: pass --project <id>");
  return p;
}

/** Set env for firebase-admin, then load a compiled module of the functions package. */
export function loadFunctionsModule<T = any>(project: string, rel: string): T {
  process.env.GCLOUD_PROJECT = project;
  process.env.GOOGLE_CLOUD_PROJECT = project;
  const file = resolve(process.env.FUNCTIONS_LIB_DIR || resolve(ROOT, "functions/lib"), rel);
  if (!existsSync(file)) throw new Error(`${file} not found. Run: npm run build -w functions`);
  const require = createRequire(import.meta.url);
  return require(file) as T;
}

export function baseUrlFor(project: string, args: Record<string, string | true>): string {
  if (typeof args["base-url"] === "string") return args["base-url"];
  if (process.env.FIRESTORE_EMULATOR_HOST) return "http://localhost:5173";
  return `https://${project}.web.app`;
}

/** Operator identity for the audit record (9.12): --operator, else the active gcloud account if available. */
export function operatorOf(args: Record<string, string | true>): string {
  if (typeof args.operator === "string") return args.operator;
  if (process.env.OPERATOR_EMAIL) return process.env.OPERATOR_EMAIL;
  throw new Error("--operator <your Google account email> is required (kept in the audit log)");
}

export function printLinkBox(title: string, link: string, expiresAt: Date) {
  const line = "=".repeat(72);
  process.stdout.write(
    `\n${line}\n${title}\n${line}\n${link}\n${line}\n` +
      `This link is shown ONCE and is not stored (only its hash). It expires ${expiresAt.toISOString()} (24h).\n` +
      `Give it to the admin in person or read it over the phone. Do not paste it into chat or e-mail.\n\n`,
  );
}
