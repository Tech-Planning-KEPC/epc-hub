// Fingerprint version settings and per-version index refs (design 6.11 지문 버전 이관 dh1 -> dh2, 6.8 읽기 예산).
//
// settings/fingerprints (functions only, written by operators; nothing here flips it automatically):
//   { searchVersions: ("dh1"|"dh2")[], writeVersions: ("dh1"|"dh2")[] }
//   Missing or invalid -> both versions written and searched (병행 기간). searchVersions must be a non-empty
//   subset of writeVersions; otherwise the defaults are used.
// fingerprintMigration/{version} (functions only): backfill and reconciliation reports. A version other than dh1
// counts as "complete" for search only after a reconciliation run recorded match=true (대조가 맞기 전의 검색
// 결과는 부분 결과).
import type { DocumentReference } from "firebase-admin/firestore";
import { db } from "../lib/firebase";
import { FP_MAX_DISTANCE, fpChunks, fpMemberIdOf } from "./keys";
import { FP_VERSIONS, type FpVersion } from "./fingerprint";

export interface FpSettings {
  searchVersions: FpVersion[];
  writeVersions: FpVersion[];
}

export const FP_SETTINGS_DEFAULTS: FpSettings = { searchVersions: [...FP_VERSIONS], writeVersions: [...FP_VERSIONS] };

export const fpSettingsRef = () => db.doc("settings/fingerprints");
export const fpMigrationRef = (v: FpVersion) => db.doc(`fingerprintMigration/${v}`);

const isVersion = (x: unknown): x is FpVersion => typeof x === "string" && (FP_VERSIONS as readonly string[]).includes(x);

export function parseFpSettings(d: Record<string, unknown> | undefined): FpSettings {
  const list = (x: unknown) =>
    Array.isArray(x) && x.length && x.every(isVersion) ? FP_VERSIONS.filter((v) => (x as string[]).includes(v)) : null;
  const write = d?.writeVersions === undefined ? [...FP_VERSIONS] : list(d.writeVersions);
  const search = d?.searchVersions === undefined ? [...FP_VERSIONS] : list(d.searchVersions);
  // Searching needs the index to be written: any invalid combination falls back to writing+searching both.
  if (!write || !search || !search.every((v) => write.includes(v))) {
    return { searchVersions: [...FP_SETTINGS_DEFAULTS.searchVersions], writeVersions: [...FP_SETTINGS_DEFAULTS.writeVersions] };
  }
  return { searchVersions: search, writeVersions: write };
}

export async function readFpSettings(): Promise<FpSettings> {
  return parseFpSettings((await fpSettingsRef().get()).data());
}

/**
 * Whether a version's index is known to be complete. dh1 is the original index (complete while written).
 * Newer versions need a reconciliation that matched (fingerprintMigration/{v}.reconcile.match).
 */
export async function completeVersions(s: FpSettings): Promise<Set<FpVersion>> {
  const out = new Set<FpVersion>();
  for (const v of s.searchVersions) {
    if (!s.writeVersions.includes(v)) continue;
    if (v === "dh1") {
      out.add(v);
      continue;
    }
    const m = (await fpMigrationRef(v).get()).data() as { reconcile?: { match?: boolean } } | undefined;
    if (m?.reconcile?.match === true) out.add(v);
  }
  return out;
}

/** Q32 threshold per version (env override DUP_FP_MAX_DISTANCE_DH2 etc.; default the dh1 value). */
export const maxDistanceOf = (v: FpVersion) => {
  const env = process.env[`DUP_FP_MAX_DISTANCE_${v.toUpperCase()}`];
  return env !== undefined && env !== "" ? Number(env) : FP_MAX_DISTANCE;
};

/** Index collection for a version: receiptFingerprints/{version}_{chunkNo}_{chunkHex}/members. */
export const fpVersionRefs = {
  members: (v: FpVersion, n: number, chunk: string) => db.collection(`receiptFingerprints/${v}_${n}_${chunk}/members`),
  member: (v: FpVersion, n: number, chunk: string, id: string) => db.doc(`receiptFingerprints/${v}_${n}_${chunk}/members/${id}`),
};

/** Fingerprints of a file doc per version (legacy docs only have `fingerprints` = dh1). */
export function fileVersionFps(f: {
  fingerprints?: string[];
  fingerprintAlgo?: string;
  fingerprintSets?: Partial<Record<FpVersion, { fps: string[]; source: string }>>;
}): Partial<Record<FpVersion, string[]>> {
  const out: Partial<Record<FpVersion, string[]>> = {};
  for (const v of FP_VERSIONS) {
    const set = f.fingerprintSets?.[v];
    if (set && Array.isArray(set.fps)) out[v] = set.fps;
  }
  if (!out.dh1 && Array.isArray(f.fingerprints) && f.fingerprints.length && (f.fingerprintAlgo ?? "dh1") === "dh1") out.dh1 = f.fingerprints;
  return out;
}

/**
 * Every index member doc of one file across all versions (for cleanup of a cancelled claim: jobs/cleanup.ts
 * should use this instead of reading only the dh1 `fingerprints`).
 */
export function fpMemberRefsOfFile(
  claimId: string,
  fileId: string,
  f: Parameters<typeof fileVersionFps>[0] & { generation: string | number },
): DocumentReference[] {
  const out: DocumentReference[] = [];
  const sets = fileVersionFps(f);
  for (const v of FP_VERSIONS) {
    (sets[v] ?? []).forEach((fp, idx) => {
      if (!fp) return;
      const id = fpMemberIdOf(claimId, fileId, idx + 1, String(f.generation));
      fpChunks(fp).forEach((chunk, n) => out.push(fpVersionRefs.member(v, n, chunk, id)));
    });
  }
  return out;
}
