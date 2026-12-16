// Reads the session-judgment constants from the compiled functions build (functions/lib). The functions side owns
// them (design 9.10.2 C/F); this module only looks them up:
//   SESSION_JUDGMENT_VERSION : integer constant, the "세션 판정 표시 상수" (floor marker)
//   STAFF_ENTRYPOINTS        : names of every callable that accepts a staff session
//   NON_STAFF_ENTRYPOINTS    : every other deployed function (optional; with it the deploy list is the union)
// Expected location: functions/src/entrypoints.ts (compiled lib/entrypoints.js). If that file is absent, any compiled
// module under functions/lib that defines STAFF_ENTRYPOINTS is accepted; SESSION_JUDGMENT_MODULE=<path relative to
// functions/> overrides both.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";

export const PREFERRED_MODULE = "lib/entrypoints.js";

export interface JudgmentConstants {
  version: number;
  staff: string[];
  nonStaff: string[] | null;
  module: string;
}

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (n.endsWith(".js")) out.push(p);
  }
  return out;
}

/** Static scan (no require): `exports.SESSION_JUDGMENT_VERSION = <int>` in the compiled build. */
export function scanJudgmentVersion(functionsDir: string): { version: number; file: string } | null {
  const libDir = resolve(functionsDir, "lib");
  const files = walk(libDir);
  const pref = resolve(functionsDir, PREFERRED_MODULE);
  files.sort((a, b) => (a === pref ? -1 : b === pref ? 1 : a.localeCompare(b)));
  for (const f of files) {
    const m = /exports\.SESSION_JUDGMENT_VERSION\s*=\s*(\d+)\s*;/.exec(readFileSync(f, "utf8"));
    if (m) return { version: Number(m[1]), file: relative(functionsDir, f) };
  }
  return null;
}

/** Load the constants (requires the module that defines STAFF_ENTRYPOINTS). Throws with a clear message if absent. */
export function loadJudgmentConstants(functionsDir: string, project = "demo-ops-scan"): JudgmentConstants {
  const override = process.env.SESSION_JUDGMENT_MODULE;
  const candidates = override ? [resolve(functionsDir, override)] : walk(resolve(functionsDir, "lib"));
  const pref = resolve(functionsDir, PREFERRED_MODULE);
  candidates.sort((a, b) => (a === pref ? -1 : b === pref ? 1 : a.localeCompare(b)));
  const defines = (f: string) => {
    const t = readFileSync(f, "utf8");
    return /exports\.STAFF_ENTRYPOINTS\s*=/.test(t) || /Object\.defineProperty\(exports,\s*"STAFF_ENTRYPOINTS"/.test(t);
  };
  const holder = existsSync(pref) && !override ? pref : candidates.find((f) => existsSync(f) && defines(f));
  if (!holder) throw new Error(`STAFF_ENTRYPOINTS not found in the functions build (expected ${PREFERRED_MODULE}); run npm run build -w functions`);
  process.env.GCLOUD_PROJECT ??= project;
  const mod = createRequire(holder)(holder);
  const scanned = scanJudgmentVersion(functionsDir);
  const version = Number(mod.SESSION_JUDGMENT_VERSION ?? scanned?.version);
  if (!Number.isInteger(version) || version < 1) throw new Error("SESSION_JUDGMENT_VERSION missing from the functions build");
  const list = (x: unknown, name: string): string[] => {
    if (!Array.isArray(x) || !x.every((s) => typeof s === "string" && /^[A-Za-z][A-Za-z0-9_-]*$/.test(s))) throw new Error(`${name} must be a string array of function names`);
    return [...new Set(x as string[])];
  };
  const staff = list(mod.STAFF_ENTRYPOINTS, "STAFF_ENTRYPOINTS");
  const nonStaff = mod.NON_STAFF_ENTRYPOINTS === undefined ? null : list(mod.NON_STAFF_ENTRYPOINTS, "NON_STAFF_ENTRYPOINTS");
  if (nonStaff) {
    const both = staff.filter((s) => nonStaff.includes(s));
    if (both.length) throw new Error(`in both STAFF_ENTRYPOINTS and NON_STAFF_ENTRYPOINTS: ${both.join(", ")}`);
  }
  return { version, staff, nonStaff, module: relative(functionsDir, holder) };
}

/** All functions to deploy: the union when NON_STAFF_ENTRYPOINTS exists (else only the staff list, with a warning). */
export function deployList(c: JudgmentConstants): { names: string[]; complete: boolean } {
  if (!c.nonStaff) return { names: [...c.staff].sort(), complete: false };
  return { names: [...new Set([...c.staff, ...c.nonStaff])].sort(), complete: true };
}

/**
 * Cross-check the lists against the exports of functions/lib/index.js when it can be loaded: every export must be
 * listed (else a staff entrypoint could be missing from STAFF_ENTRYPOINTS). Returns problems; [] when fine or when
 * index.js cannot be loaded (reported in `note`).
 */
export function crossCheckExports(functionsDir: string, c: JudgmentConstants): { problems: string[]; note?: string } {
  const index = resolve(functionsDir, "lib/index.js");
  let names: string[];
  try {
    names = Object.keys(createRequire(index)(index));
  } catch (e) {
    return { problems: [], note: `could not load ${index} for the export cross-check: ${(e as Error).message.split("\n")[0]}` };
  }
  const listed = new Set([...c.staff, ...(c.nonStaff ?? [])]);
  const problems: string[] = [];
  if (c.nonStaff) for (const n of names) if (!listed.has(n)) problems.push(`export ${n} is in neither STAFF_ENTRYPOINTS nor NON_STAFF_ENTRYPOINTS`);
  for (const n of listed) if (!names.includes(n)) problems.push(`${n} is listed but not exported by functions/lib/index.js`);
  return { problems };
}
