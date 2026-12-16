// Git and argument helpers for the ops scripts.
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const git = (args: string[], root = ROOT) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

export const headCommit = (root = ROOT) => git(["rev-parse", "HEAD"], root);

export function assertCommitId(c: string) {
  if (!/^[0-9a-f]{40}$/.test(c)) throw new Error(`--commit must be a full 40-hex commit id, got '${c}'`);
}

/** Tracked/untracked changes except per-project functions env files (left out of the tree hash). */
export function dirtyFiles(root = ROOT): string[] {
  return git(["status", "--porcelain", "--untracked-files=normal"], root)
    .split("\n")
    .filter(Boolean)
    .map((l) => l.slice(3))
    .filter((p) => !/^functions\/\.env(\..*)?$/.test(p));
}

export const fileAtCommit = (commit: string, path: string, root = ROOT) =>
  execFileSync("git", ["show", `${commit}:${path}`], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

export function parseArgs(argv: string[]): { _: string[]; [k: string]: string | true | string[] } {
  const out: { _: string[]; [k: string]: string | true | string[] } = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else out[key] = true;
  }
  return out;
}

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export function fail(msg: string): never {
  process.stderr.write(`ERROR: ${msg}\n`);
  process.exit(1);
}

/** True when this module is the script node was started with. */
export function isMain(metaUrl: string): boolean {
  return !!process.argv[1] && metaUrl === pathToFileURL(process.argv[1]).href;
}
