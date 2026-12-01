// Fingerprint version migration dh1 -> dh2 (design 6.11 지문 버전 이관: 채우기, 완료 판정).
//
// backfillFingerprintVersion: for every claim file that already has fingerprints of the base version but not the
//   target version, compute the target from the stored copy (legacy photos: source "resaved"; PDFs and new
//   photos as in scan.ts), then re-sync the claim's index members in every written version. Idempotent: files
//   that already have the version at their generation are skipped. Files that cannot be done are listed.
// reconcileFingerprintVersions: compares, per claim file page, the set (file, page, generation, status) present
//   in the two version indexes (read from the member docs themselves). Optionally repairs the claims that differ
//   (recompute + re-sync) so the caller can repeat until it matches. The result is recorded in
//   fingerprintMigration/{target}.reconcile; scan.ts treats the target index as complete only when match=true.
// Neither function changes settings/fingerprints (search versions are switched by an operator).
import { FieldPath } from "firebase-admin/firestore";
import { db, Timestamp } from "../lib/firebase";
import { fpChunks, fpMemberIdOf, refs } from "./keys";
import type { FpVersion } from "./fingerprint";
import { fileVersionFps, fpMigrationRef, fpVersionRefs, readFpSettings } from "./fpVersions";
import { ensureFingerprints, syncFingerprintMembers, type FileDoc } from "./scan";

const LIST_MAX = 200;
const CLAIM_PAGE = 100;

async function* allClaimIds(startAfter?: string): AsyncGenerator<string> {
  let last = startAfter ?? null;
  for (;;) {
    let q = db.collection("claims").orderBy(FieldPath.documentId()).select().limit(CLAIM_PAGE);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    for (const d of snap.docs) yield d.id;
    if (snap.size < CLAIM_PAGE) return;
    last = snap.docs[snap.size - 1].id;
  }
}

const filesOf = async (claimId: string) =>
  (await refs.files(claimId).get()).docs.map((d) => ({ ...(d.data() as FileDoc), fileId: d.id }));

const hasVersion = (f: FileDoc, v: FpVersion) =>
  (f.fingerprintGeneration === undefined || f.fingerprintGeneration === String(f.generation)) && Array.isArray(fileVersionFps(f)[v]) && fileVersionFps(f)[v]!.length > 0;
/** Legacy docs have no fingerprintGeneration but a dh1 `fingerprints` list. */
const hasBase = (f: FileDoc, v: FpVersion) =>
  Array.isArray(fileVersionFps(f)[v]) && fileVersionFps(f)[v]!.length > 0;

export interface BackfillReport {
  target: FpVersion;
  claims: number;
  filesDone: number;
  filesSkipped: number;
  failed: string[];
  lastClaimId: string | null;
}

export async function backfillFingerprintVersion(
  opts: { target?: FpVersion; base?: FpVersion; startAfter?: string; maxClaims?: number; log?: (s: string) => void } = {},
): Promise<BackfillReport> {
  const target = opts.target ?? "dh2";
  const base = opts.base ?? "dh1";
  const settings = await readFpSettings();
  if (!settings.writeVersions.includes(target)) throw new Error(`${target} is not in settings/fingerprints.writeVersions`);
  const report: BackfillReport = { target, claims: 0, filesDone: 0, filesSkipped: 0, failed: [], lastClaimId: null };
  for await (const claimId of allClaimIds(opts.startAfter)) {
    if (opts.maxClaims && report.claims >= opts.maxClaims) break;
    report.claims++;
    report.lastClaimId = claimId;
    let touched = false;
    for (const f of await filesOf(claimId)) {
      // Only files already in the base index; files never fingerprinted get both versions from their scan job.
      if (!hasBase(f, base)) continue;
      if (hasVersion(f, target)) {
        report.filesSkipped++;
        continue;
      }
      try {
        const out = await ensureFingerprints(claimId, f, settings.writeVersions);
        const fps = out[target] ?? [];
        if (!fps.length || fps.every((x) => !x)) report.failed.push(`${claimId}/${f.fileId}: no_fingerprint`);
        report.filesDone++;
        touched = true;
      } catch (e) {
        report.failed.push(`${claimId}/${f.fileId}: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`);
      }
    }
    // Members follow the claim's current state (active/released) in every written version.
    if (touched) await syncFingerprintMembers(claimId);
    opts.log?.(`claim ${claimId} done`);
  }
  await fpMigrationRef(target).set(
    {
      backfill: {
        at: Timestamp.now(),
        claims: report.claims,
        filesDone: report.filesDone,
        filesSkipped: report.filesSkipped,
        failedCount: report.failed.length,
        failed: report.failed.slice(0, LIST_MAX),
        lastClaimId: report.lastClaimId,
      },
    },
    { merge: true },
  );
  return report;
}

/** (file, page, generation, status) elements of one file in one version's index, read from its member docs. */
async function indexElements(claimId: string, f: FileDoc, v: FpVersion): Promise<string[]> {
  const fps = fileVersionFps(f)[v] ?? [];
  const out: string[] = [];
  for (let i = 0; i < fps.length; i++) {
    const fp = fps[i];
    if (!fp) continue;
    const page = i + 1;
    const gen = String(f.generation);
    const id = fpMemberIdOf(claimId, f.fileId, page, gen);
    const snaps = await db.getAll(...fpChunks(fp).map((c, n) => fpVersionRefs.member(v, n, c, id)));
    const statuses = new Set(snaps.map((s) => (s.exists ? String(s.get("status")) : "missing")));
    // All four chunk members must exist and agree; anything else is its own (mismatching) element.
    const status = statuses.size === 1 ? [...statuses][0] : `inconsistent(${[...statuses].sort().join("/")})`;
    out.push(`${f.fileId}|${page}|${gen}|${status}`);
  }
  return out;
}

export interface ReconcileReport {
  a: FpVersion;
  b: FpVersion;
  match: boolean;
  claims: number;
  files: number;
  elements: Record<FpVersion, number>;
  mismatches: string[];
  mismatchCount: number;
  repairedClaims: number;
}

export async function reconcileFingerprintVersions(
  opts: { a?: FpVersion; b?: FpVersion; repair?: boolean; log?: (s: string) => void } = {},
): Promise<ReconcileReport> {
  const a = opts.a ?? "dh1";
  const b = opts.b ?? "dh2";
  const settings = await readFpSettings();
  const report: ReconcileReport = { a, b, match: true, claims: 0, files: 0, elements: { dh1: 0, dh2: 0 }, mismatches: [], mismatchCount: 0, repairedClaims: 0 };
  for await (const claimId of allClaimIds()) {
    report.claims++;
    let differs = false;
    for (const f of await filesOf(claimId)) {
      const sa = await indexElements(claimId, f, a);
      const sb = await indexElements(claimId, f, b);
      if (!sa.length && !sb.length) continue;
      report.files++;
      report.elements[a] += sa.length;
      report.elements[b] += sb.length;
      const setB = new Set(sb);
      const setA = new Set(sa);
      const onlyA = sa.filter((x) => !setB.has(x));
      const onlyB = sb.filter((x) => !setA.has(x));
      if (onlyA.length || onlyB.length) {
        differs = true;
        report.mismatchCount += onlyA.length + onlyB.length;
        for (const x of onlyA) if (report.mismatches.length < LIST_MAX) report.mismatches.push(`${claimId}: only ${a} ${x}`);
        for (const x of onlyB) if (report.mismatches.length < LIST_MAX) report.mismatches.push(`${claimId}: only ${b} ${x}`);
      }
    }
    if (differs) {
      report.match = false;
      if (opts.repair) {
        // 다르면 누락분을 다시 계산: recompute missing versions, then re-sync members of every written version.
        for (const f of await filesOf(claimId)) {
          if (hasBase(f, a) || hasBase(f, b)) await ensureFingerprints(claimId, f, settings.writeVersions).catch(() => undefined);
        }
        await syncFingerprintMembers(claimId);
        report.repairedClaims++;
      }
    }
    opts.log?.(`claim ${claimId} checked`);
  }
  await fpMigrationRef(b).set(
    {
      reconcile: {
        at: Timestamp.now(),
        against: a,
        match: report.match,
        claims: report.claims,
        files: report.files,
        elements: report.elements,
        mismatchCount: report.mismatchCount,
        mismatches: report.mismatches,
        repairedClaims: report.repairedClaims,
      },
    },
    { merge: true },
  );
  return report;
}
