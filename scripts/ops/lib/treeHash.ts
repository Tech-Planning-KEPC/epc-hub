// Normalized source tree hash `sourceTreeSha256` (design 9.10.2 F "실행 코드의 증명").
//
//   sourceTreeSha256 = SHA-256 over the packaged functions directory, files sorted by relative path ("/"-separated,
//   compared as UTF-8 bytes), each contributing  `<path>\0<hex SHA-256 of content>\n`.
//
// Zip metadata (timestamps, modes, order, compression) is ignored, so the same commit built with the pinned lockfile
// and compiler yields the same hash whatever zip the Firebase CLI produced. Per-project settings files (`.env`,
// `.env.<project>`, `.env.<alias>`, i.e. any file whose name is `.env` or starts with `.env.`) are left out whether or
// not the bundle contains them, and listed in `excludedFiles`.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { relative, resolve, sep } from "node:path";
import { inflateRawSync } from "node:zlib";

export interface TreeFile {
  path: string;
  content: Buffer;
}

export interface TreeHash {
  sha256: string;
  fileCount: number;
  excludedFiles: string[];
}

/** `.env` and `.env.*` at any depth. */
export function isExcludedConfigFile(path: string): boolean {
  const base = path.split("/").pop() ?? "";
  return base === ".env" || base.startsWith(".env.");
}

export function normalizePath(p: string): string {
  let s = p.split("\\").join("/");
  while (s.startsWith("./")) s = s.slice(2);
  if (s.startsWith("/") || s.split("/").includes("..")) throw new Error(`unsafe path in source tree: ${p}`);
  return s;
}

const sha256hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

export function sourceTreeSha256(files: TreeFile[]): TreeHash {
  const excluded: string[] = [];
  const kept: { path: string; digest: string }[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const p = normalizePath(f.path);
    if (p.endsWith("/")) continue; // directory entry
    if (seen.has(p)) throw new Error(`duplicate path in source tree: ${p}`);
    seen.add(p);
    if (isExcludedConfigFile(p)) {
      excluded.push(p);
      continue;
    }
    kept.push({ path: p, digest: sha256hex(f.content) });
  }
  kept.sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));
  const h = createHash("sha256");
  for (const k of kept) h.update(`${k.path}\0${k.digest}\n`, "utf8");
  return { sha256: h.digest("hex"), fileCount: kept.length, excludedFiles: excluded.sort() };
}

/** Minimal zip reader (stored and deflate entries, no zip64) for the uploaded function source bundles. */
export function readZip(buf: Buffer): TreeFile[] {
  const EOCD = 0x06054b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip file (no end of central directory)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) throw new Error("zip64 bundles are not supported");
  const out: TreeFile[] = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad central directory entry");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error(`bad local header for ${name}`);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    let content: Buffer;
    if (method === 0) content = Buffer.from(raw);
    else if (method === 8) content = inflateRawSync(raw);
    else throw new Error(`unsupported zip compression method ${method} for ${name}`);
    out.push({ path: name, content });
  }
  return out;
}

export const zipTreeSha256 = (zip: Buffer) => sourceTreeSha256(readZip(zip));

/**
 * The files the Firebase CLI would package for `functionsDir`, using the CLI's own directory walker and ignore rules
 * (firebase.json `functions[].ignore` plus the CLI's fixed additions), so the local hash is computed over exactly the
 * same file set. Requires the pinned firebase-tools from the root package.json.
 */
export function localPackagedFiles(root: string, functionsDir: string, ignore: string[]): Promise<TreeFile[]> {
  const require = createRequire(resolve(root, "package.json"));
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fsAsync = require("firebase-tools/lib/fsAsync");
  const ign = [...(ignore.length ? ignore : ["node_modules", ".git"]), "firebase-debug.log", "firebase-debug.*.log", ".runtimeconfig.json"];
  return fsAsync.readdirRecursive({ path: functionsDir, ignoreStrings: ign }).then((files: { name: string }[]) =>
    files.map((f) => ({ path: relative(functionsDir, f.name).split(sep).join("/"), content: readFileSync(f.name) })),
  );
}

/** Functions source dir and ignore list from firebase.json (default codebase). */
export function functionsPackagingConfig(root: string): { dir: string; ignore: string[] } {
  const cfg = JSON.parse(readFileSync(resolve(root, "firebase.json"), "utf8"));
  const fn = Array.isArray(cfg.functions) ? cfg.functions.find((f: any) => (f.codebase ?? "default") === "default") : cfg.functions;
  if (!fn?.source) throw new Error("firebase.json has no default functions codebase");
  return { dir: resolve(root, fn.source), ignore: Array.isArray(fn.ignore) ? [...fn.ignore] : [] };
}

export async function localTreeSha256(root: string): Promise<TreeHash> {
  const { dir, ignore } = functionsPackagingConfig(root);
  return sourceTreeSha256(await localPackagedFiles(root, dir, ignore));
}
