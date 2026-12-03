// 참고 후보 계산 작업 (design 6.8, 11 computeReceiptFingerprints). Key = claimId + round; re-running gives the
// same result (index member ids are claim/file/page/generation). Also keeps fingerprint members' status in
// line with the claim (released when the file left the current round or the claim was cancelled).
// Fingerprint versions (6.11 지문 버전 이관): every version in settings/fingerprints.writeVersions is computed
// and indexed (new, resubmit, cancel, restore all go through syncMembers); every version in searchVersions is
// searched with its own read budget and the candidates are merged.
import { FieldPath, type WriteBatch } from "firebase-admin/firestore";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { logger } from "firebase-functions/v2";
import { REGION } from "../shared/constants";
import type { Claim, ClaimFile } from "../shared/types";
import { bucket, db, Timestamp } from "../lib/firebase";
import { FP_CHUNK_BUDGET, FP_CHUNK_PAGE, MAX_CANDIDATES, SCAN_MAX_ATTEMPTS, fpChunks, fpMemberIdOf, hamming, refs, thumbPathOf } from "./keys";
import type { FingerprintSet, FpMemberDoc, ImageCandidate, ScanDetail, ScanVersionDetail } from "./model";
import { FP_VERSIONS, fingerprintFile, type FpSource, type FpVersion, type VersionPlan } from "./fingerprint";
import { completeVersions, fileVersionFps, fpVersionRefs, maxDistanceOf, readFpSettings } from "./fpVersions";

export type FileDoc = ClaimFile & {
  fingerprintGeneration?: string;
  fingerprintAlgo?: string;
  thumbnailPages?: number[];
  fingerprintSets?: Partial<Record<FpVersion, FingerprintSet>>;
  imgprocVersion?: string | null;
  imgprocMode?: "gray" | "color" | null;
};

type PageFps = Partial<Record<FpVersion, string>>;

interface OwnPage {
  receiptId: string;
  fileId: string;
  page: number;
  fps: PageFps;
}

async function commitAll(ops: ((b: WriteBatch) => void)[]) {
  for (let i = 0; i < ops.length; i += 400) {
    const b = db.batch();
    ops.slice(i, i + 400).forEach((op) => op(b));
    await b.commit();
  }
}

/** Storage calls here are idempotent (same path, same bytes), so transient 5xx errors are retried in place. */
async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e: any) {
      const code = Number(e?.code);
      if (i >= tries || (code && code < 500 && code !== 429)) throw e;
      await new Promise((r) => setTimeout(r, 250 * i));
    }
  }
}

/** Version sets of a file doc that belong to its current generation, with their input source. */
function currentSets(f: FileDoc): Partial<Record<FpVersion, FingerprintSet>> {
  // Docs written before generations were recorded count as the current generation.
  if (f.fingerprintGeneration !== undefined && f.fingerprintGeneration !== String(f.generation)) return {};
  const out: Partial<Record<FpVersion, FingerprintSet>> = {};
  const fps = fileVersionFps(f);
  for (const v of FP_VERSIONS) {
    if (!fps[v] || !fps[v]!.length) continue;
    // Legacy docs (dh1 only, no fingerprintSets): computed from the stored copy; PDFs are stored as uploaded.
    out[v] = { fps: fps[v]!, source: f.fingerprintSets?.[v]?.source ?? (f.contentType === "application/pdf" ? "upload" : "resaved") };
  }
  return out;
}

/** Object metadata written by claimant/files.ts storeCopy for processed photos (imgproc + upload fingerprints). */
interface StoredMeta {
  imgprocVersion?: string;
  imgprocMode?: string;
  fpDh1?: string;
  fpDh2?: string;
}

/**
 * Fingerprint one archived file at its recorded generation, for the given versions (cached on the file doc per
 * generation and version). New photos carry their upload-based fingerprints in the stored object's metadata
 * (source "upload"); legacy photos are fingerprinted from the stored re-saved copy (source "resaved").
 */
export async function ensureFingerprints(
  claimId: string,
  f: FileDoc,
  versions: readonly FpVersion[] = FP_VERSIONS,
): Promise<Partial<Record<FpVersion, (string | null)[]>>> {
  const have = currentSets(f);
  const missing = versions.filter((v) => !have[v]);
  const result = () => Object.fromEntries(versions.filter((v) => have[v]).map((v) => [v, have[v]!.fps.map((x) => x || null)]));
  if (!missing.length) return result();

  const obj = bucket().file(f.path, { generation: f.generation as any });
  const [[buf], [meta]] = await Promise.all([withRetry(() => obj.download()), withRetry(() => obj.getMetadata())]);
  const custom = (meta.metadata ?? {}) as StoredMeta;
  const isPdf = f.contentType === "application/pdf";
  const processed = !isPdf && !!custom.imgprocVersion;

  const photoPlan: VersionPlan = {};
  const sources: Partial<Record<FpVersion, FpSource>> = {};
  for (const v of missing) {
    if (isPdf) sources[v] = "upload";
    else if (processed) {
      // The upload bytes are gone after submit; only the values computed at submit can be "upload" based.
      const value = v === "dh1" ? custom.fpDh1 : custom.fpDh2;
      photoPlan[v] = { value: value && /^[0-9a-f]{16}$/.test(value) ? value : null };
      sources[v] = "upload";
    } else {
      photoPlan[v] = { source: "resaved" };
      sources[v] = "resaved";
    }
  }
  const pages = await fingerprintFile(buf, f.contentType, { versions: missing, photoPlan });

  const thumbPages: number[] = [];
  for (const p of pages) {
    if (!p.thumbnail) continue;
    const thumb = p.thumbnail;
    await withRetry(() =>
      bucket()
        .file(thumbPathOf(claimId, f.fileId, p.page))
        .save(thumb, { contentType: "image/jpeg", resumable: false, metadata: { cacheControl: "private, max-age=0" } }),
    );
    thumbPages.push(p.page);
  }
  for (const v of missing) have[v] = { fps: pages.map((p) => p.fingerprints[v] ?? ""), source: sources[v]! };

  const update: Record<string, unknown> = {
    fingerprintSets: have,
    fingerprintGeneration: String(f.generation),
    thumbnailPath: thumbPages.length ? thumbPathOf(claimId, f.fileId, thumbPages[0]) : null,
    thumbnailPages: thumbPages,
  };
  // `fingerprints` stays the dh1 list (read by the finance screen and cleanup).
  if (have.dh1) {
    update.fingerprints = have.dh1.fps;
    update.fingerprintAlgo = "dh1";
  }
  if (f.imgprocVersion === undefined) {
    update.imgprocVersion = processed ? custom.imgprocVersion : null;
    update.imgprocMode = processed && (custom.imgprocMode === "gray" || custom.imgprocMode === "color") ? custom.imgprocMode : null;
  }
  await refs.file(claimId, f.fileId).update(update);
  Object.assign(f, update);
  return result();
}

/**
 * Set fingerprint index members of all this claim's files, in every written version: active for current-round
 * files, else released. Member ids are claim/file/page/generation, so re-running gives the same result.
 */
async function syncMembers(claimId: string, claim: Claim | undefined, files: FileDoc[], current: Map<string, string>, versions: readonly FpVersion[]) {
  const now = Timestamp.now();
  const ops: ((b: WriteBatch) => void)[] = [];
  const live = !!claim && claim.status !== "cancelled";
  for (const f of files) {
    const sets = currentSets(f);
    const receiptId = current.get(f.fileId);
    const active = live && receiptId !== undefined;
    for (const v of versions) {
      const set = sets[v];
      if (!set) continue;
      set.fps.forEach((fp, idx) => {
        if (!fp) return;
        const page = idx + 1;
        const generation = String(f.generation);
        const id = fpMemberIdOf(claimId, f.fileId, page, generation);
        const base = { kind: "fp" as const, claimId, fileId: f.fileId, page, generation, fingerprint: fp, version: v, source: set.source };
        fpChunks(fp).forEach((chunk, n) => {
          const ref = fpVersionRefs.member(v, n, chunk, id);
          if (active) {
            const doc: FpMemberDoc = { ...base, receiptId: receiptId!, round: claim!.round, status: "active", updatedAt: now };
            ops.push((b) => b.set(ref, doc));
          } else {
            ops.push((b) => b.set(ref, { ...base, status: "released", updatedAt: now }, { merge: true }));
          }
        });
      });
    }
  }
  await commitAll(ops);
}

const currentFileMap = (claim: Claim | undefined) =>
  new Map((claim?.entries ?? []).flatMap((e) => e.fileIds.map((fid) => [fid, e.receiptId] as [string, string])));

/** Fingerprint-member status sync only (cancel / restore / backfill), in every written version. */
export async function syncFingerprintMembers(claimId: string) {
  const settings = await readFpSettings();
  const claim = (await refs.claim(claimId).get()).data() as Claim | undefined;
  const files = (await refs.files(claimId).get()).docs.map((d) => ({ ...(d.data() as FileDoc), fileId: d.id }));
  await syncMembers(claimId, claim, files, currentFileMap(claim), settings.writeVersions);
}

/** Read active members of one chunk value of one version, up to the read budget (per version, 6.8). */
async function readChunk(v: FpVersion, n: number, chunk: string): Promise<{ docs: FpMemberDoc[]; truncated: boolean }> {
  const docs: FpMemberDoc[] = [];
  let last: string | null = null;
  while (docs.length < FP_CHUNK_BUDGET) {
    let q = fpVersionRefs.members(v, n, chunk).where("status", "==", "active").orderBy(FieldPath.documentId()).limit(FP_CHUNK_PAGE);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    snap.docs.forEach((d) => docs.push(d.data() as FpMemberDoc));
    if (snap.size < FP_CHUNK_PAGE) return { docs, truncated: false };
    last = snap.docs[snap.size - 1].id;
  }
  let q = fpVersionRefs.members(v, n, chunk).where("status", "==", "active").orderBy(FieldPath.documentId()).limit(1);
  if (last) q = q.startAfter(last);
  return { docs, truncated: !(await q.get()).empty };
}

export type ScanOutcome = { skipped: true } | { skipped: false; status: "done" | "partial" };

export async function runDuplicateScan(claimId: string, round: number): Promise<ScanOutcome> {
  const claim = (await refs.claim(claimId).get()).data() as Claim | undefined;
  if (!claim || claim.round !== round || claim.status === "cancelled") return { skipped: true };
  const settings = await readFpSettings();
  const complete = await completeVersions(settings);

  const current = currentFileMap(claim);
  const fileSnaps = await refs.files(claimId).get();
  const files = fileSnaps.docs.map((d) => ({ ...(d.data() as FileDoc), fileId: d.id }));
  const byId = new Map(files.map((f) => [f.fileId, f]));

  // 1. Fingerprints (every written version) for the current round's files, at their recorded generation.
  const own: OwnPage[] = [];
  let pagesTotal = 0;
  for (const e of claim.entries) {
    for (const fid of e.fileIds) {
      const f = byId.get(fid);
      if (!f) throw new Error(`file doc missing: ${fid}`);
      const byVersion = await ensureFingerprints(claimId, f, settings.writeVersions);
      const pageCount = Math.max(0, ...Object.values(byVersion).map((l) => l?.length ?? 0));
      pagesTotal += pageCount;
      for (let i = 0; i < pageCount; i++) {
        const fps: PageFps = {};
        for (const v of settings.writeVersions) {
          const fp = byVersion[v]?.[i];
          if (fp) fps[v] = fp;
        }
        own.push({ receiptId: e.receiptId, fileId: fid, page: i + 1, fps });
      }
    }
  }

  // 2. Index members (idempotent, every written version) + release members of files no longer in the round.
  await syncMembers(claimId, claim, [...byId.values()], current, settings.writeVersions);
  const latest = (await refs.claim(claimId).get()).data() as Claim | undefined;
  if (!latest || latest.status === "cancelled" || latest.round !== round) {
    await syncFingerprintMembers(claimId);
    return { skipped: true };
  }

  // 3. Candidate search per searched version over its 4 chunks, active members only, re-filtered by the full
  //    distance of the SAME version. Candidates of all versions are merged per page pair.
  const chunkCache = new Map<string, Promise<{ docs: FpMemberDoc[]; truncated: boolean }>>();
  const best = new Map<string, Omit<ImageCandidate, "foundAt">>();
  const perVersion: Partial<Record<FpVersion, ScanVersionDetail>> = {};
  for (const v of settings.searchVersions) {
    perVersion[v] = { pagesFingerprinted: 0, chunksRead: 0, chunksTruncated: 0, membersRead: 0, indexComplete: complete.has(v) };
  }
  let pagesCovered = 0;
  for (const p of own) {
    if (settings.searchVersions.some((v) => p.fps[v] && complete.has(v))) pagesCovered++;
    for (const v of settings.searchVersions) {
      const fp = p.fps[v];
      if (!fp) continue;
      const stat = perVersion[v]!;
      stat.pagesFingerprinted++;
      const limit = maxDistanceOf(v);
      const chunks = fpChunks(fp);
      for (let n = 0; n < 4; n++) {
        const key = `${v}_${n}_${chunks[n]}`;
        if (!chunkCache.has(key)) {
          const pr = readChunk(v, n, chunks[n]);
          chunkCache.set(key, pr);
          const r = await pr;
          stat.chunksRead++;
          stat.membersRead += r.docs.length;
          if (r.truncated) stat.chunksTruncated++;
        }
        const { docs } = await chunkCache.get(key)!;
        for (const m of docs) {
          if (m.claimId === claimId) continue;
          if (m.version && m.version !== v) continue;
          const distance = hamming(fp, m.fingerprint);
          if (distance > limit) continue;
          const k = `${p.fileId}_${p.page}|${m.claimId}_${m.fileId}_${m.page}`;
          const prev = best.get(k);
          const distances = { ...(prev?.distances ?? {}) };
          if (distances[v] === undefined || distances[v]! > distance) distances[v] = distance;
          best.set(k, {
            claimId: m.claimId,
            receiptId: m.receiptId,
            fileId: m.fileId,
            page: m.page,
            ownReceiptId: p.receiptId,
            ownFileId: p.fileId,
            ownPage: p.page,
            distance: Math.min(...Object.values(distances).map(Number)),
            distances,
          });
        }
      }
    }
  }

  // 4. Live check: the candidate's claim is not cancelled and the file is still in its current round.
  const otherIds = [...new Set([...best.values()].map((c) => c.claimId))];
  const others = new Map<string, Claim>();
  if (otherIds.length) {
    const snaps = await db.getAll(...otherIds.map((id) => refs.claim(id)));
    snaps.forEach((s) => s.exists && others.set(s.id, s.data() as Claim));
  }
  const now = Timestamp.now();
  const image: Record<string, ImageCandidate[]> = {};
  for (const c of best.values()) {
    const oc = others.get(c.claimId);
    if (!oc || oc.status === "cancelled") continue;
    const entry = oc.entries.find((e) => e.fileIds.includes(c.fileId));
    if (!entry) continue;
    (image[c.ownReceiptId] ??= []).push({ ...c, receiptId: entry.receiptId, foundAt: now });
  }
  for (const k of Object.keys(image)) image[k] = image[k].sort((a, b) => a.distance - b.distance).slice(0, MAX_CANDIDATES);

  const stats = Object.values(perVersion);
  const chunksTruncated = stats.reduce((s, x) => s + x.chunksTruncated, 0);
  // Partial: a read budget was hit, or some page was not searched in an index known to be complete
  // (unfingerprinted page, or only versions whose reconciliation has not matched yet).
  const status: "done" | "partial" = chunksTruncated > 0 || pagesCovered < pagesTotal ? "partial" : "done";
  const detail: ScanDetail = {
    round,
    status,
    pagesTotal,
    pagesFingerprinted: own.filter((p) => settings.searchVersions.some((v) => p.fps[v])).length,
    chunksRead: chunkCache.size,
    chunksTruncated,
    membersRead: stats.reduce((s, x) => s + x.membersRead, 0),
    error: null,
    at: now,
    versions: perVersion,
  };

  // 5. Results: own review doc (this round) and reverse links on the candidates' review docs (확인 뒤 새 후보).
  await refs.review(claimId).set({ claimId }, { merge: true });
  await refs.review(claimId).update({ [`rounds.${round}`]: { image, computedAt: now }, scan: detail });
  const reverseOps: ((b: WriteBatch) => void)[] = [];
  for (const list of Object.values(image)) {
    for (const c of list) {
      const rev: ImageCandidate = {
        claimId,
        receiptId: c.ownReceiptId,
        fileId: c.ownFileId,
        page: c.ownPage,
        ownReceiptId: c.receiptId,
        ownFileId: c.fileId,
        ownPage: c.page,
        distance: c.distance,
        distances: c.distances,
        foundAt: now,
      };
      const key = `${claimId}_${c.ownFileId}_${c.ownPage}__${c.fileId}_${c.page}`;
      reverseOps.push((b) => b.set(refs.review(c.claimId), { claimId: c.claimId, reverse: { [key]: rev } }, { merge: true }));
    }
  }
  await commitAll(reverseOps);
  await setScanStatus(claimId, round, status);
  return { skipped: false, status };
}

async function setScanStatus(claimId: string, round: number, status: "done" | "partial" | "failed") {
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(refs.claim(claimId));
    const c = snap.data() as Claim | undefined;
    if (!c || c.round !== round) return; // a newer round has its own job
    tx.update(refs.claim(claimId), { duplicateScan: { round, status, at: Timestamp.now() } });
  });
}

export async function markScanFailed(claimId: string, round: number, error: string) {
  const now = Timestamp.now();
  const detail: ScanDetail = {
    round,
    status: "failed",
    pagesTotal: 0,
    pagesFingerprinted: 0,
    chunksRead: 0,
    chunksTruncated: 0,
    membersRead: 0,
    error: error.slice(0, 300),
    at: now,
  };
  await refs.review(claimId).set({ claimId, scan: detail }, { merge: true });
  await setScanStatus(claimId, round, "failed");
}

/**
 * Process one scanJobs doc with at most SCAN_MAX_ATTEMPTS attempts (6.8: 3번 재시도). Throwing makes the
 * trigger retry; after the last attempt the round is marked failed so finance can acknowledge it.
 */
export async function processScanJob(jobId: string): Promise<void> {
  const ref = refs.scanJob(jobId);
  const claimed = await db.runTransaction(async (tx) => {
    const d = (await tx.get(ref)).data() as { kind: "scan" | "sync"; claimId: string; round?: number; attempts?: number; status: string } | undefined;
    if (!d || d.status === "done" || d.status === "failed") return null;
    const attempt = (d.attempts ?? 0) + 1;
    tx.update(ref, { attempts: attempt, status: "running", startedAt: Timestamp.now() });
    return { ...d, attempt };
  });
  if (!claimed) return;
  try {
    if (claimed.kind === "scan") await runDuplicateScan(claimed.claimId, claimed.round!);
    else await syncFingerprintMembers(claimed.claimId);
    await ref.update({ status: "done", finishedAt: Timestamp.now() });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.warn("duplicate scan job failed", { jobId, attempt: claimed.attempt, error: msg });
    if (claimed.attempt >= SCAN_MAX_ATTEMPTS) {
      if (claimed.kind === "scan") await markScanFailed(claimed.claimId, claimed.round!, msg);
      await ref.update({ status: "failed", lastError: msg.slice(0, 300), finishedAt: Timestamp.now() });
      return;
    }
    await ref.update({ status: "queued", lastError: msg.slice(0, 300) });
    throw e;
  }
}

export const computeReceiptFingerprints = onDocumentCreated(
  { document: "scanJobs/{jobId}", region: REGION, retry: true, memory: "1GiB", timeoutSeconds: 540 },
  async (event) => processScanJob(event.params.jobId),
);
