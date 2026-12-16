// Local (no network) steps of scripts/deploy.sh (design 9.10.2 F, 9.10.1 B).
//   node scripts/ops/deploy-helpers.ts floor-check
//       Refuse when firestore.rules lacks sessionAlive( or the functions build lacks SESSION_JUDGMENT_VERSION.
//   node scripts/ops/deploy-helpers.ts dev-rules <workDir>
//       Write <workDir>/firestore.rules (marker -> dev exception) and <workDir>/firebase.json (firestore section only).
//   node scripts/ops/deploy-helpers.ts judgment-env <projectId> <alias>
//       Put SESSION_JUDGMENT_VERSION=<build constant> into functions/.env.<projectId>; refuse when another env file
//       the CLI reads for this deploy sets it.
//   node scripts/ops/deploy-helpers.ts tree-hash
//       Print the local packaging tree hash (sourceTreeSha256) of the functions build.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { JUDGMENT_ENV } from "./lib/config.ts";
import { scanJudgmentVersion } from "./lib/entrypoints.ts";
import { isMain, ROOT } from "./lib/repo.ts";
import { checkProdRulesSource, devRulesTransform } from "./lib/rulesSource.ts";
import { localTreeSha256 } from "./lib/treeHash.ts";

export function floorProblems(root: string): string[] {
  const errs = checkProdRulesSource(readFileSync(resolve(root, "firestore.rules"), "utf8"));
  if (!scanJudgmentVersion(resolve(root, "functions"))) errs.push(`the functions build has no ${JUDGMENT_ENV} constant (below the rollback floor, 9.10.2 F); run npm run build -w functions`);
  return errs;
}

/** Set KEY=value in dotenv text (replace the first line, drop later duplicates, or append). */
export function setEnvLine(text: string, key: string, value: string): { text: string; changed: boolean } {
  const lines = text.split("\n");
  const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  let seen = false;
  const out: string[] = [];
  for (const l of lines) {
    if (re.test(l)) {
      if (seen) continue;
      seen = true;
      out.push(`${key}=${value}`);
    } else out.push(l);
  }
  if (!seen) {
    if (out.length && out[out.length - 1] === "") out.splice(out.length - 1, 0, `${key}=${value}`);
    else out.push(`${key}=${value}`);
  }
  const next = out.join("\n");
  return { text: next, changed: next !== text };
}

function main(argv: string[]) {
  const [cmd, a, b] = argv;
  if (cmd === "floor-check") {
    const errs = floorProblems(ROOT);
    for (const e of errs) process.stderr.write(`ERROR: ${e}\n`);
    process.exit(errs.length ? 1 : 0);
  }
  if (cmd === "dev-rules") {
    if (!a) throw new Error("dev-rules <workDir>");
    const src = readFileSync(join(ROOT, "firestore.rules"), "utf8");
    writeFileSync(join(a, "firestore.rules"), devRulesTransform(src));
    const cfg = JSON.parse(readFileSync(join(ROOT, "firebase.json"), "utf8"));
    const out = { firestore: { rules: join(a, "firestore.rules"), indexes: join(ROOT, cfg.firestore.indexes) } };
    writeFileSync(join(a, "firebase.json"), JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === "judgment-env") {
    if (!a || !b) throw new Error("judgment-env <projectId> <alias>");
    const found = scanJudgmentVersion(resolve(ROOT, "functions"));
    if (!found) throw new Error(`no ${JUDGMENT_ENV} in the functions build`);
    const re = new RegExp(`^\\s*(?:export\\s+)?${JUDGMENT_ENV}\\s*=`, "m");
    if (a !== b) {
      const aliasFile = join(ROOT, "functions", `.env.${b}`);
      if (existsSync(aliasFile) && re.test(readFileSync(aliasFile, "utf8"))) throw new Error(`functions/.env.${b} sets ${JUDGMENT_ENV}; it belongs only in functions/.env.${a}`);
    }
    const file = join(ROOT, "functions", `.env.${a}`);
    const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
    const { text, changed } = setEnvLine(cur, JUDGMENT_ENV, String(found.version));
    if (changed) writeFileSync(file, text);
    process.stdout.write(`${JUDGMENT_ENV}=${found.version} in functions/.env.${a}${changed ? " (updated)" : ""}\n`);
    return;
  }
  if (cmd === "tree-hash") {
    localTreeSha256(ROOT).then((h) => process.stdout.write(`${JSON.stringify(h, null, 2)}\n`));
    return;
  }
  throw new Error("usage: deploy-helpers.ts floor-check | dev-rules <dir> | judgment-env <projectId> <alias> | tree-hash");
}

if (isMain(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`ERROR: ${(e as Error).message}\n`);
    process.exit(1);
  }
}
