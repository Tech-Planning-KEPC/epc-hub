// Pure matching and state checks on Cloud Functions / Cloud Run responses (design 9.10.2 F "함수 배포의 결과",
// "실행 코드의 증명", "recovering을 끝내는 조건").

export interface LroOperation {
  name: string;
  done?: boolean;
  error?: { code?: number; message?: string };
  metadata?: { target?: string; createTime?: string; endTime?: string; verb?: string; [k: string]: unknown };
}

export interface TrafficEntry {
  type?: string;
  revision?: string;
  percent?: number;
  tag?: string;
}

export interface RunService {
  name: string;
  reconciling?: boolean;
  traffic?: TrafficEntry[];
  trafficStatuses?: TrafficEntry[];
  latestReadyRevision?: string;
  latestCreatedRevision?: string;
}

export interface RunRevision {
  name: string;
  createTime?: string;
  containers?: { env?: { name: string; value?: string }[] }[];
}

export interface CfFunction {
  name: string;
  state?: string;
  updateTime?: string;
  buildConfig?: {
    sourceProvenance?: { resolvedStorageSource?: { bucket: string; object: string; generation?: string } };
  };
  serviceConfig?: { service?: string; revision?: string; environmentVariables?: Record<string, string> };
}

export const shortName = (n: string | undefined) => (n ?? "").split("/").pop() ?? "";
export const functionResource = (project: string, region: string, fn: string) => `projects/${project}/locations/${region}/functions/${fn}`;

/**
 * The operations of one function deploy: target is exactly that function resource and created at or after the
 * deploy start (server time of the fence before the CLI ran). Operations of other functions in the same window are
 * never matched.
 */
export function matchDeployOperations(ops: LroOperation[], target: string, notBeforeMs: number): LroOperation[] {
  return ops
    .filter((o) => o.metadata?.target === target)
    .filter((o) => {
      const t = Date.parse(o.metadata?.createTime ?? "");
      return Number.isFinite(t) && t >= notBeforeMs;
    })
    .sort((a, b) => Date.parse(a.metadata!.createTime!) - Date.parse(b.metadata!.createTime!));
}

export const unfinished = (ops: LroOperation[]) => ops.filter((o) => !o.done);

export type Check = { ok: true } | { ok: false; reason: string };

/**
 * Serving check: `revision` receives 100% of the traffic, no other revision receives any, and no traffic entry
 * carries a tag (a tag gives a revision a direct URL). Uses the observed trafficStatuses.
 */
export function checkTraffic(svc: RunService, revision: string): Check {
  const want = shortName(revision);
  if (!want) return { ok: false, reason: "function has no serviceConfig.revision" };
  if (svc.reconciling) return { ok: false, reason: `${shortName(svc.name)} is reconciling (rollout in progress)` };
  const st = svc.trafficStatuses ?? [];
  if (!st.length) return { ok: false, reason: `${shortName(svc.name)} reports no traffic status` };
  const tagged = st.filter((t) => t.tag);
  if (tagged.length) return { ok: false, reason: `traffic tag(s) present: ${tagged.map((t) => `${t.tag}->${shortName(t.revision)}`).join(", ")}` };
  const specTagged = (svc.traffic ?? []).filter((t) => t.tag);
  if (specTagged.length) return { ok: false, reason: `traffic tag(s) configured: ${specTagged.map((t) => t.tag).join(", ")}` };
  let mine = 0;
  for (const t of st) {
    const r = shortName(t.revision);
    const pct = t.percent ?? 0;
    if (r === want) mine += pct;
    else if (pct > 0) return { ok: false, reason: `revision ${r || "(latest)"} still receives ${pct}%` };
  }
  if (mine !== 100) return { ok: false, reason: `revision ${want} receives ${mine}%, not 100%` };
  return { ok: true };
}

/** Revisions that currently receive traffic. */
export const servingRevisions = (svc: RunService) =>
  [...new Set((svc.trafficStatuses ?? []).filter((t) => (t.percent ?? 0) > 0).map((t) => shortName(t.revision)))];

export function revisionEnv(rev: RunRevision, key: string): string | undefined {
  for (const c of rev.containers ?? []) for (const e of c.env ?? []) if (e.name === key) return e.value;
  return undefined;
}

/** SESSION_JUDGMENT_VERSION on a revision is an integer >= floor (and == exact when given). */
export function checkJudgmentEnv(rev: RunRevision, key: string, floor: number, exact?: number): Check {
  const raw = revisionEnv(rev, key);
  if (raw == null) return { ok: false, reason: `${shortName(rev.name)} has no ${key}` };
  if (!/^\d+$/.test(raw)) return { ok: false, reason: `${shortName(rev.name)} ${key}=${raw} is not an integer` };
  const v = Number(raw);
  if (v < floor) return { ok: false, reason: `${shortName(rev.name)} ${key}=${v} < floor ${floor}` };
  if (exact != null && v !== exact) return { ok: false, reason: `${shortName(rev.name)} ${key}=${v}, build has ${exact}` };
  return { ok: true };
}

export function createdAtOrAfter(rev: RunRevision, notBeforeMs: number): boolean {
  const t = Date.parse(rev.createTime ?? "");
  return Number.isFinite(t) && t >= notBeforeMs;
}

/** Snapshot used for the two-read stability check (rules release updateTime + per-function serving state). */
export interface StabilitySnapshot {
  rulesUpdateTime: string;
  rulesRuleset: string;
  functions: Record<string, { revision: string; traffic: string }>;
}

export const trafficSignature = (svc: RunService) =>
  JSON.stringify((svc.trafficStatuses ?? []).map((t) => [shortName(t.revision), t.percent ?? 0, t.tag ?? ""]).sort());

export function sameSnapshot(a: StabilitySnapshot, b: StabilitySnapshot): Check {
  if (a.rulesUpdateTime !== b.rulesUpdateTime || a.rulesRuleset !== b.rulesRuleset) return { ok: false, reason: "rules release changed between reads" };
  const keys = new Set([...Object.keys(a.functions), ...Object.keys(b.functions)]);
  for (const k of keys) {
    const x = a.functions[k];
    const y = b.functions[k];
    if (!x || !y || x.revision !== y.revision || x.traffic !== y.traffic) return { ok: false, reason: `${k} revision/traffic changed between reads` };
  }
  return { ok: true };
}

export interface LiveRelease {
  commit: string;
  sourceTreeSha256: string;
  revisions: Record<string, string>;
  rulesRelease: { ruleset: string; updateTime: string };
}

/** Compare what serves now with settings/liveRelease (exact revision per function, exact rules release). */
export function compareWithLiveRelease(
  live: LiveRelease,
  now: { revisions: Record<string, string>; rulesRelease: { ruleset: string; updateTime: string } },
): string[] {
  const diffs: string[] = [];
  if (shortName(live.rulesRelease.ruleset) !== shortName(now.rulesRelease.ruleset)) diffs.push(`rules ruleset ${shortName(now.rulesRelease.ruleset)} != liveRelease ${shortName(live.rulesRelease.ruleset)}`);
  if (live.rulesRelease.updateTime !== now.rulesRelease.updateTime) diffs.push(`rules updateTime ${now.rulesRelease.updateTime} != liveRelease ${live.rulesRelease.updateTime}`);
  const keys = new Set([...Object.keys(live.revisions), ...Object.keys(now.revisions)]);
  for (const k of [...keys].sort()) {
    if (!(k in live.revisions)) diffs.push(`${k}: not in liveRelease`);
    else if (!(k in now.revisions)) diffs.push(`${k}: not serving now`);
    else if (shortName(live.revisions[k]) !== shortName(now.revisions[k])) diffs.push(`${k}: serving ${now.revisions[k]} != liveRelease ${live.revisions[k]}`);
  }
  return diffs;
}
