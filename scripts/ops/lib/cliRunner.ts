// Firebase CLI pinned to ONE credential: impersonation of this run's account by numeric uniqueId (design 9.10.2 F
// "함수는 CLI로 하나씩"). The CLI runs with HOME / XDG_CONFIG_HOME / CLOUDSDK_CONFIG in a per-run temp folder holding a
// single ADC file; FIREBASE_TOKEN, GOOGLE_APPLICATION_CREDENTIALS, the operator's CLI login and every other variable
// outside a short whitelist are not passed. The kill timer equals the grant's remaining time but is not a safety basis
// (the IAM condition expiry is).
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ENV_WHITELIST = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "SYSTEMROOT"];

export function isolatedEnv(dir: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ENV_WHITELIST) if (base[k]) env[k] = base[k] as string;
  env.HOME = dir;
  env.XDG_CONFIG_HOME = join(dir, ".config");
  env.CLOUDSDK_CONFIG = join(dir, ".config", "gcloud");
  env.TMPDIR = join(dir, "tmp");
  env.npm_config_cache = join(dir, "npm-cache");
  env.FUNCTIONS_DEPLOY_UNCHANGED = "true"; // never "skip unchanged": every target must produce its own operation
  env.FIREBASE_CLI_DISABLE_UPDATE_CHECK = "true";
  return env;
}

/** The operator's own ADC (authorized_user) is the impersonation source. Other types are refused. */
export function readOperatorAdc(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const candidates = [
    env.CLOUDSDK_CONFIG ? join(env.CLOUDSDK_CONFIG, "application_default_credentials.json") : "",
    join(env.HOME || homedir(), ".config", "gcloud", "application_default_credentials.json"),
  ].filter(Boolean);
  const file = candidates.find((f) => existsSync(f));
  if (!file) throw new Error("operator ADC not found (run: gcloud auth application-default login)");
  const j = JSON.parse(readFileSync(file, "utf8"));
  if (j.type !== "authorized_user") throw new Error(`operator ADC must be an authorized_user credential (found ${j.type})`);
  return j;
}

export function impersonatedAdc(source: Record<string, unknown>, uniqueId: string): Record<string, unknown> {
  if (!/^\d+$/.test(uniqueId)) throw new Error("impersonation must use the numeric uniqueId");
  return {
    type: "impersonated_service_account",
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${uniqueId}:generateAccessToken`,
    source_credentials: source,
    delegates: [],
  };
}

export interface CliRun {
  code: number | null;
  timedOut: boolean;
}

// The temp folder holds a copy of the operator's refresh token inside the impersonation ADC: remove it on any exit.
const liveDirs = new Set<string>();
let exitHookInstalled = false;
function trackDir(dir: string) {
  liveDirs.add(dir);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const d of liveDirs) rmSync(d, { recursive: true, force: true });
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(sig, () => {
      for (const d of liveDirs) rmSync(d, { recursive: true, force: true });
      process.exit(130);
    });
  }
}

export class IsolatedCli {
  readonly dir: string;
  private root: string;

  constructor(root: string, uniqueId: string, source: Record<string, unknown>) {
    this.root = root;
    this.dir = mkdtempSync(join(tmpdir(), "epc-ops-cli-"));
    chmodSync(this.dir, 0o700);
    trackDir(this.dir);
    for (const d of [".config/gcloud", "tmp", "npm-cache"]) mkdirSync(join(this.dir, d), { recursive: true, mode: 0o700 });
    const adc = JSON.stringify(impersonatedAdc(source, uniqueId), null, 2);
    writeFileSync(join(this.dir, ".config/gcloud/application_default_credentials.json"), adc, { mode: 0o600 });
  }

  /** firebase deploy --only functions:<fn>. Resolves with the exit code (never trusted as the result). */
  deployFunction(project: string, fn: string, timeoutMs: number, log: (s: string) => void): Promise<CliRun> {
    const bin = resolve(this.root, "node_modules/.bin/firebase");
    if (!existsSync(bin)) throw new Error(`${bin} not found (npm ci at the repository root)`);
    return new Promise((done) => {
      const child = spawn(bin, ["deploy", "--project", project, "--only", `functions:${fn}`, "--force", "--non-interactive"], {
        cwd: this.root,
        env: isolatedEnv(this.dir),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
      }, Math.max(1000, timeoutMs));
      const pipe = (s: NodeJS.ReadableStream) => s.on("data", (b) => String(b).split("\n").filter(Boolean).forEach((l) => log(`  [cli ${fn}] ${l}`)));
      pipe(child.stdout!);
      pipe(child.stderr!);
      child.on("close", (code) => {
        clearTimeout(timer);
        done({ code, timedOut });
      });
      child.on("error", () => {
        clearTimeout(timer);
        done({ code: null, timedOut });
      });
    });
  }

  dispose() {
    rmSync(this.dir, { recursive: true, force: true });
    liveDirs.delete(this.dir);
  }
}
