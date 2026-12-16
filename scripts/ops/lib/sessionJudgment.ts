// Core of scripts/verify-session-judgment (design 9.10.2 F 1·2). Dev project only. Writes the dev
// verifiedReleases/{commit} record only when every check passed AND the dev rules release did not change during the run.
import { JUDGMENT_ENV, MIN_SESSION_JUDGMENT_VERSION } from "./config.ts";
import type { Gcp } from "./gcp.ts";
import { runVectors, type Probes, type TestAccount, type VectorResult } from "./judgmentVectors.ts";
import { VERIFIED_RELEASES, type VerifiedRelease } from "./liveCheck.ts";
import { checkJudgmentEnv, checkTraffic, servingRevisions, shortName } from "./operations.ts";
import { classifyDevRules, sha256Text } from "./rulesSource.ts";
import { readZip, sourceTreeSha256, type TreeHash } from "./treeHash.ts";

export interface SessionJudgmentInput {
  gcp: Gcp;
  devProject: string;
  isDev: (p: string) => boolean;
  region: string;
  commit: string;
  /** firestore.rules at `commit` (production source). */
  prodSrc: string;
  staff: string[];
  /** every deployed function (tree hash, traffic) */
  all: string[];
  version: number;
  /** Local packaging of the same commit, when built: must equal the dev deployment's tree. */
  localTree: TreeHash | null;
  probes: Probes;
  accounts: TestAccount[];
  write: boolean;
  log?: (s: string) => void;
}

export interface SessionJudgmentResult {
  ok: boolean;
  problems: string[];
  vectors: VectorResult[];
  record?: VerifiedRelease;
  written: boolean;
}

export async function verifySessionJudgment(i: SessionJudgmentInput): Promise<SessionJudgmentResult> {
  if (!i.isDev(i.devProject)) throw new Error(`refused: ${i.devProject} is not a listed dev project`);
  const log = i.log ?? (() => undefined);
  const problems: string[] = [];
  const rel1 = await i.gcp.getRelease(i.devProject);
  const devSrc = await i.gcp.getRulesetSource(rel1.rulesetName);
  const devRulesSha256 = sha256Text(devSrc);
  const prodRulesSha256 = sha256Text(i.prodSrc);
  const kind = classifyDevRules(devRulesSha256, i.prodSrc);
  if (!kind) problems.push("dev rules are neither this commit's firestore.rules nor its fixed dev transform (another branch's rules?)");
  else log(`dev rules = ${kind === "prod" ? "production source" : "production source + dev admin-TOTP transform"}`);

  const trees = new Map<string, TreeHash>();
  const revs: Record<string, string> = {};
  const staff = new Set(i.staff);
  for (const fn of [...new Set([...i.staff, ...i.all])].sort()) {
    const f = await i.gcp.getFunction(i.devProject, i.region, fn);
    if (!f) {
      problems.push(`${fn}: not deployed in dev`);
      continue;
    }
    if (f.state !== "ACTIVE") problems.push(`${fn}: state ${f.state}`);
    const svcName = f.serviceConfig?.service;
    const rev = shortName(f.serviceConfig?.revision);
    if (!svcName || !rev) {
      problems.push(`${fn}: no service/revision`);
      continue;
    }
    revs[fn] = rev;
    const svc = await i.gcp.getService(svcName);
    const t = checkTraffic(svc, rev);
    if (!t.ok) problems.push(`${fn}: ${t.reason}`);
    if (staff.has(fn)) {
      for (const r of servingRevisions(svc)) {
        const c = checkJudgmentEnv(await i.gcp.getRevision(`${svcName}/revisions/${r}`), JUDGMENT_ENV, MIN_SESSION_JUDGMENT_VERSION, i.version);
        if (!c.ok) problems.push(`${fn}: ${c.reason}`);
      }
    }
    const s = f.buildConfig?.sourceProvenance?.resolvedStorageSource;
    if (!s) {
      problems.push(`${fn}: no resolvedStorageSource`);
      continue;
    }
    const key = `${s.bucket}/${s.object}#${s.generation ?? ""}`;
    if (!trees.has(key)) {
      try {
        trees.set(key, sourceTreeSha256(readZip(await i.gcp.downloadObject(s.bucket, s.object, s.generation))));
      } catch (e) {
        problems.push(`${fn}: bundle not readable (${(e as Error).message})`);
      }
    }
  }
  const distinct = [...new Set([...trees.values()].map((t) => t.sha256))];
  if (distinct.length > 1) problems.push(`dev functions were built from ${distinct.length} different source trees`);
  if (distinct.length === 0) problems.push("no dev source tree could be computed");
  const tree = distinct.length === 1 ? [...trees.values()][0] : null;
  if (tree && i.localTree && tree.sha256 !== i.localTree.sha256) problems.push(`dev deployment tree ${tree.sha256} != local packaging ${i.localTree.sha256} (dev runs another commit?)`);

  const vec = problems.length ? { results: [] as VectorResult[], ok: false } : await runVectors(i.probes, i.accounts);
  for (const r of vec.results) if (!r.ok) problems.push(`vector ${r.id}: ${r.note}`);

  const rel2 = await i.gcp.getRelease(i.devProject);
  if (rel2.updateTime !== rel1.updateTime || rel2.rulesetName !== rel1.rulesetName) problems.push("dev rules release changed during the run");
  for (const fn of Object.keys(revs)) {
    const f = await i.gcp.getFunction(i.devProject, i.region, fn);
    if (shortName(f?.serviceConfig?.revision) !== revs[fn]) problems.push(`${fn}: revision changed during the run`);
  }

  if (problems.length || !tree) return { ok: false, problems, vectors: vec.results, written: false };
  const record: VerifiedRelease = { sourceTreeSha256: tree.sha256, devRulesSha256, prodRulesSha256, excludedFiles: tree.excludedFiles };
  if (!i.write) return { ok: true, problems, vectors: vec.results, record, written: false };
  await i.gcp.firestore(i.devProject).runTransaction(async (tx) => {
    // verifiedAt gets only the REQUEST_TIME transform: a value (even null) plus a transform on one field is rejected.
    tx.set(`${VERIFIED_RELEASES}/${i.commit}`, { ...record }, { serverTimeFields: ["verifiedAt"] });
  });
  return { ok: true, problems, vectors: vec.results, record, written: true };
}
