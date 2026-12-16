// Read-only checks of what actually serves requests (design 9.10.2 F 2 "운영은 ... 실제로 요청을 처리하는 것을 읽기만").
// Used by scripts/verify-live-judgment, by deploy-locked right after a deploy (download mode) and by
// open-remember-device (liveRelease mode). Never writes.
import { JUDGMENT_ENV } from "./config.ts";
import type { Gcp } from "./gcp.ts";
import {
  checkJudgmentEnv,
  checkTraffic,
  compareWithLiveRelease,
  servingRevisions,
  shortName,
  trafficSignature,
  unfinished,
  type CfFunction,
  type LiveRelease,
  type StabilitySnapshot,
} from "./operations.ts";
import { sha256Text } from "./rulesSource.ts";
import { zipTreeSha256 } from "./treeHash.ts";

export interface VerifiedRelease {
  sourceTreeSha256: string;
  devRulesSha256: string;
  prodRulesSha256: string;
  excludedFiles: string[];
  verifiedAt?: Date | null;
}

export const VERIFIED_RELEASES = "verifiedReleases";

export function decodeVerifiedRelease(d: Record<string, any> | null): VerifiedRelease | null {
  if (!d) return null;
  const hex = (x: unknown) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
  if (!hex(d.sourceTreeSha256) || !hex(d.devRulesSha256) || !hex(d.prodRulesSha256)) throw new Error("verifiedReleases record is malformed");
  return {
    sourceTreeSha256: d.sourceTreeSha256,
    devRulesSha256: d.devRulesSha256,
    prodRulesSha256: d.prodRulesSha256,
    excludedFiles: Array.isArray(d.excludedFiles) ? d.excludedFiles.map(String) : [],
    verifiedAt: d.verifiedAt ?? null,
  };
}

export type TreeCache = Map<string, string>;

/** Tree hash of the bundle a function was built from (buildConfig.sourceProvenance.resolvedStorageSource). */
export async function functionTreeHash(gcp: Gcp, f: CfFunction, cache: TreeCache = new Map()): Promise<string> {
  const s = f.buildConfig?.sourceProvenance?.resolvedStorageSource;
  if (!s?.bucket || !s.object) throw new Error(`${shortName(f.name)} has no resolvedStorageSource`);
  const key = `${s.bucket}/${s.object}#${s.generation ?? ""}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const h = zipTreeSha256(await gcp.downloadObject(s.bucket, s.object, s.generation)).sha256;
  cache.set(key, h);
  return h;
}

export interface LiveCheckInput {
  gcp: Gcp;
  project: string;
  region: string;
  commit: string;
  record: VerifiedRelease;
  /** STAFF_ENTRYPOINTS: ACTIVE, 100% traffic, no tags, every serving revision's env >= floor. */
  staff: string[];
  /** Further functions checked for ACTIVE/traffic/tree (deploy mode: all deployed functions). */
  others?: string[];
  floor: number;
  /** When set, the env must equal this (right after a deploy of this build). */
  exactVersion?: number;
  mode: "download" | "liveRelease";
  liveRelease?: LiveRelease | null;
  /**
   * download mode: function -> revision already verified for this same source tree (an existing liveRelease whose
   * sourceTreeSha256 equals the record's, whatever its commit). A function still serving exactly that revision is
   * not downloaded again (bundles expire after ~1 day).
   */
  knownGood?: Record<string, string>;
  log?: (s: string) => void;
}

export interface LiveObserved {
  revisions: Record<string, string>;
  rulesRelease: { ruleset: string; updateTime: string };
  rulesSha256: string;
  treeHashes: Record<string, string>;
}

export interface LiveCheckResult {
  ok: boolean;
  problems: string[];
  observed: LiveObserved;
}

export async function liveCheck(i: LiveCheckInput): Promise<LiveCheckResult> {
  const problems: string[] = [];
  const log = i.log ?? (() => undefined);
  const release = await i.gcp.getRelease(i.project);
  const rulesSha256 = sha256Text(await i.gcp.getRulesetSource(release.rulesetName));
  if (rulesSha256 !== i.record.prodRulesSha256) problems.push(`rules: active ruleset ${shortName(release.rulesetName)} source hash ${rulesSha256} != prodRulesSha256 ${i.record.prodRulesSha256}`);
  const observed: LiveObserved = { revisions: {}, rulesRelease: { ruleset: release.rulesetName, updateTime: release.updateTime }, rulesSha256, treeHashes: {} };

  const staff = new Set(i.staff);
  const names = [...new Set([...i.staff, ...(i.others ?? [])])].sort();
  const cache: TreeCache = new Map();
  for (const fn of names) {
    const f = await i.gcp.getFunction(i.project, i.region, fn);
    if (!f) {
      problems.push(`${fn}: not deployed`);
      continue;
    }
    if (f.state !== "ACTIVE") problems.push(`${fn}: state ${f.state ?? "(none)"}`);
    const svcName = f.serviceConfig?.service;
    const rev = shortName(f.serviceConfig?.revision);
    if (!svcName || !rev) {
      problems.push(`${fn}: no Cloud Run service/revision`);
      continue;
    }
    observed.revisions[fn] = rev;
    const svc = await i.gcp.getService(svcName);
    const t = checkTraffic(svc, rev);
    if (!t.ok) problems.push(`${fn}: ${t.reason}`);
    if (staff.has(fn)) {
      for (const r of servingRevisions(svc)) {
        const c = checkJudgmentEnv(await i.gcp.getRevision(`${svc.name}/revisions/${r}`), JUDGMENT_ENV, i.floor, i.exactVersion);
        if (!c.ok) problems.push(`${fn}: ${c.reason}`);
      }
    }
    if (i.mode === "download" && i.knownGood?.[fn] && shortName(i.knownGood[fn]) === rev) {
      observed.treeHashes[fn] = i.record.sourceTreeSha256;
    } else if (i.mode === "download") {
      try {
        const h = await functionTreeHash(i.gcp, f, cache);
        observed.treeHashes[fn] = h;
        if (h !== i.record.sourceTreeSha256) problems.push(`${fn}: source tree ${h} != verified ${i.record.sourceTreeSha256}`);
      } catch (e) {
        problems.push(`${fn}: tree hash not computable (${(e as Error).message})`);
      }
    }
    log(`checked ${fn}`);
  }

  const cfOps = unfinished(await i.gcp.listFunctionOperations(i.project, i.region));
  if (cfOps.length) problems.push(`functions operations in progress: ${cfOps.map((o) => shortName(o.name)).join(", ")}`);
  const runOps = unfinished(await i.gcp.listRunOperations(i.project, i.region));
  if (runOps.length) problems.push(`Cloud Run operations in progress: ${runOps.map((o) => shortName(o.name)).join(", ")}`);

  if (i.mode === "liveRelease") {
    const lr = i.liveRelease;
    if (!lr) problems.push("검증된 운영 릴리스 없음 (settings/liveRelease missing)");
    else {
      if (lr.commit !== i.commit) problems.push(`liveRelease is commit ${lr.commit}, not ${i.commit}`);
      if (lr.sourceTreeSha256 !== i.record.sourceTreeSha256) problems.push("liveRelease tree hash differs from the verified record");
      // Compare only the functions this run looked at that liveRelease knows, plus every liveRelease entry.
      const nowRevs: Record<string, string> = {};
      for (const k of new Set([...Object.keys(lr.revisions), ...Object.keys(observed.revisions)])) if (observed.revisions[k]) nowRevs[k] = observed.revisions[k];
      for (const k of Object.keys(lr.revisions)) if (!names.includes(k) && !nowRevs[k]) problems.push(`${k}: in liveRelease but not checked (add it to the function lists)`);
      problems.push(...compareWithLiveRelease(lr, { revisions: nowRevs, rulesRelease: observed.rulesRelease }).map((d) => `liveRelease: ${d}`));
    }
  }
  return { ok: problems.length === 0, problems, observed };
}

/** Snapshot for the two-read stability check (recovering exit, settling ③). */
export async function stabilitySnapshot(gcp: Gcp, project: string, region: string, functions: string[]): Promise<StabilitySnapshot> {
  const rel = await gcp.getRelease(project);
  const out: StabilitySnapshot = { rulesUpdateTime: rel.updateTime, rulesRuleset: rel.rulesetName, functions: {} };
  for (const fn of functions) {
    const f = await gcp.getFunction(project, region, fn);
    if (!f?.serviceConfig?.service) {
      out.functions[fn] = { revision: "(none)", traffic: "" };
      continue;
    }
    const svc = await gcp.getService(f.serviceConfig.service);
    out.functions[fn] = { revision: shortName(f.serviceConfig.revision), traffic: trafficSignature(svc) + (svc.reconciling ? "|reconciling" : "") };
  }
  return out;
}

export interface ServingNow {
  /** function -> serviceConfig.revision */
  revisions: Record<string, string>;
  rulesRelease: { ruleset: string; updateTime: string };
  /**
   * function -> why its traffic is not "that revision at 100%, nothing else, no tag" (split traffic, an older
   * revision still receiving some, a traffic tag, a rollout in progress, no service). Empty when clean.
   */
  traffic: Record<string, string>;
}

/**
 * What serves now, for the start-time comparison with settings/liveRelease (design 9.10.2 F "같은 비교": the traffic
 * revisions and tags and the rules release). Per function: serviceConfig.revision plus its Cloud Run traffic split
 * and tags (checkTraffic: 100% to that revision, no other revision with traffic, no tag).
 */
export async function observeServing(gcp: Gcp, project: string, region: string, functions: string[]): Promise<ServingNow> {
  const rel = await gcp.getRelease(project);
  const revisions: Record<string, string> = {};
  const traffic: Record<string, string> = {};
  for (const fn of functions) {
    const f = await gcp.getFunction(project, region, fn);
    const rev = shortName(f?.serviceConfig?.revision);
    if (!rev) continue;
    revisions[fn] = rev;
    const svcName = f?.serviceConfig?.service;
    if (!svcName) {
      traffic[fn] = "no Cloud Run service";
      continue;
    }
    const t = checkTraffic(await gcp.getService(svcName), rev);
    if (!t.ok) traffic[fn] = t.reason;
  }
  return { revisions, rulesRelease: { ruleset: rel.rulesetName, updateTime: rel.updateTime }, traffic };
}

/** Differences between what serves now and settings/liveRelease, traffic split and tags included. */
export function servingDiffs(lr: LiveRelease, now: ServingNow): string[] {
  return [...compareWithLiveRelease(lr, now), ...Object.entries(now.traffic).sort().map(([fn, why]) => `${fn}: traffic ${why}`)];
}

export function decodeLiveRelease(d: Record<string, any> | null): LiveRelease | null {
  if (!d) return null;
  return {
    commit: String(d.commit ?? ""),
    sourceTreeSha256: String(d.sourceTreeSha256 ?? ""),
    revisions: Object.fromEntries(Object.entries(d.revisions ?? {}).map(([k, v]) => [k, String(v)])),
    rulesRelease: { ruleset: String(d.rulesRelease?.ruleset ?? ""), updateTime: String(d.rulesRelease?.updateTime ?? "") },
  };
}
