// 참고 후보 계산 작업 (design 6.8, 11 computeReceiptFingerprints). Key = claimId + round; re-running gives the
// same result (index member ids are claim/file/page/generation). Also keeps fingerprint members' status in
// line with the claim (released when the file left the current round or the claim was cancelled).
import { FieldPath, type WriteBatch } from "firebase-admin/firestore";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { logger } from "firebase-functions/v2";
import { REGION } from "../shared/constants";
import type { Claim, ClaimFile } from "../shared/types";
import { bucket, db, Timestamp } from "../lib/firebase";
import {
  FP_ALGO,
  FP_CHUNK_BUDGET,
  FP_CHUNK_PAGE,
  FP_MAX_DISTANCE,
  MAX_CANDIDATES,
  SCAN_MAX_ATTEMPTS,
  fpChunks,
  fpMemberIdOf,
  hamming,
  refs,
  thumbPathOf,
} from "./keys";
import type { FpMemberDoc, ImageCandidate, ScanDetail } from "./model";
import { fingerprintFile } from "./fingerprint";

type FileDoc = ClaimFile & { fingerprintGeneration?: string; fingerprintAlgo?: string; thumbnailPages?: number[] };

interface OwnPage {
  receiptId: string;
  fileId: string;
  page: number;
  fingerprint: string;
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

/** Fingerprint one archived file at its recorded generation (cached on the file doc per generation). */
async function ensureFingerprints(claimId: string, f: FileDoc): Promise<{ fps: (string | null)[] }> {
  if (f.fingerprintAlgo === FP_ALGO && f.fingerprintGeneration === String(f.generation) && Array.isArray(f.fingerprints) && f.fingerprints.length) {
    return { fps: f.fingerprints.map((x) => x || null) };
  }
  const [buf] = await withRetry(() => bucket().file(f.path, { generation: f.generation }).download());
  const pages = await fingerprintFile(buf, f.contentType);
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
  const fps = pages.map((p) => p.fingerprint);
  await refs.file(claimId, f.fileId).set(
    {
      fingerprints: fps.map((x) => x ?? ""),
      fingerprintAlgo: FP_ALGO,
      fingerprintGeneration: String(f.generation),
      thumbnailPath: thumbPages.length ? thumbPathOf(claimId, f.fileId, thumbPages[0]) : null,
      thumbnailPages: thumbPages,
    },
    { merge: true },
  );
  return { fps };
}

/** Set fingerprint index members of all this claim's files: active for current-round files, else released. */
async function syncMembers(claimId: string, claim: Claim | undefined, files: FileDoc[], current: Map<string, string>) {
  const now = Timestamp.now();
  const ops: ((b: WriteBatch) => void)[] = [];
  const live = !!claim && claim.status !== "cancelled";
  for (const f of files) {
    if (f.fingerprintAlgo !== FP_ALGO || !Array.isArray(f.fingerprints)) continue;
    const receiptId = current.get(f.fileId);
    const active = live && receiptId !== undefined;
    f.fingerprints.forEach((fp, idx) => {
      if (!fp) return;
      const page = idx + 1;
      const id = fpMemberIdOf(claimId, f.fileId, page, String(f.generation));
      fpChunks(fp).forEach((chunk, n) => {
        const ref = refs.fpMember(n, chunk, id);
        if (active) {
          const doc: FpMemberDoc = {
            kind: "fp",
            claimId,
            receiptId: receiptId!,
            fileId: f.fileId,
            page,
            generation: String(f.generation),
            round: claim!.round,
            fingerprint: fp,
            status: "active",
            updatedAt: now,
          };
          ops.push((b) => b.set(ref, doc));
        } else {
          ops.push((b) => b.set(ref, { status: "released", updatedAt: now }, { merge: true }));
        }
      });
    });
  }
  await commitAll(ops);
}

const currentFileMap = (claim: Claim | undefined) =>
  new Map((claim?.entries ?? []).flatMap((e) => e.fileIds.map((fid) => [fid, e.receiptId] as [string, string])));

/** Fingerprint-member status sync only (cancel / restore). */
export async function syncFingerprintMembers(claimId: string) {
  const claim = (await refs.claim(claimId).get()).data() as Claim | undefined;
  const files = (await refs.files(claimId).get()).docs.map((d) => ({ ...(d.data() as FileDoc), fileId: d.id }));
  await syncMembers(claimId, claim, files, currentFileMap(claim));
}

/** Read active members of one chunk value, up to the read budget. */
async function readChunk(n: number, chunk: string): Promise<{ docs: FpMemberDoc[]; truncated: boolean }> {
  const docs: FpMemberDoc[] = [];
  let last: string | null = null;
  while (docs.length < FP_CHUNK_BUDGET) {
    let q = refs.fpMembers(n, chunk).where("status", "==", "active").orderBy(FieldPath.documentId()).limit(FP_CHUNK_PAGE);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    snap.docs.forEach((d) => docs.push(d.data() as FpMemberDoc));
    if (snap.size < FP_CHUNK_PAGE) return { docs, truncated: false };
    last = snap.docs[snap.size - 1].id;
  }
  let q = refs.fpMembers(n, chunk).where("status", "==", "active").orderBy(FieldPath.documentId()).limit(1);
  if (last) q = q.startAfter(last);
  return { docs, truncated: !(await q.get()).empty };
}

export type ScanOutcome = { skipped: true } | { skipped: false; status: "done" | "partial" };

export async function runDuplicateScan(claimId: string, round: number): Promise<ScanOutcome> {
  const claim = (await refs.claim(claimId).get()).data() as Claim | undefined;
  if (!claim || claim.round !== round || claim.status === "cancelled") return { skipped: true };

  const current = currentFileMap(claim);
  const fileSnaps = await refs.files(claimId).get();
  const files = fileSnaps.docs.map((d) => ({ ...(d.data() as FileDoc), fileId: d.id }));
  const byId = new Map(files.map((f) => [f.fileId, f]));

  // 1. Fingerprints for the current round's files (at their recorded generation).
  const own: OwnPage[] = [];
  let pagesTotal = 0;
  for (const e of claim.entries) {
    for (const fid of e.fileIds) {
      const f = byId.get(fid);
      if (!f) throw new Error(`file doc missing: ${fid}`);
      const { fps } = await ensureFingerprints(claimId, f);
      const fresh = (await refs.file(claimId, fid).get()).data() as FileDoc;
      byId.set(fid, { ...fresh, fileId: fid });
      pagesTotal += fps.length;
      fps.forEach((fp, i) => fp && own.push({ receiptId: e.receiptId, fileId: fid, page: i + 1, fingerprint: fp }));
    }
  }

  // 2. Index members (idempotent) + release members of files no longer in the round.
  await syncMembers(claimId, claim, [...byId.values()], current);

  // 3. Candidate search over the 4 chunks, active members only, re-filtered by full distance.
  const chunkCache = new Map<string, Promise<{ docs: FpMemberDoc[]; truncated: boolean }>>();
  const best = new Map<string, Omit<ImageCandidate, "foundAt">>();
  let chunksTruncated = 0;
  let membersRead = 0;
  for (const p of own) {
    const chunks = fpChunks(p.fingerprint);
    for (let n = 0; n < 4; n++) {
      const key = `${n}_${chunks[n]}`;
      if (!chunkCache.has(key)) {
        const pr = readChunk(n, chunks[n]);
        chunkCache.set(key, pr);
        const r = await pr;
        membersRead += r.docs.length;
        if (r.truncated) chunksTruncated++;
      }
      const { docs } = await chunkCache.get(key)!;
      for (const m of docs) {
        if (m.claimId === claimId) continue;
        const distance = hamming(p.fingerprint, m.fingerprint);
        if (distance > FP_MAX_DISTANCE) continue;
        const k = `${p.fileId}_${p.page}|${m.claimId}_${m.fileId}_${m.page}`;
        const prev = best.get(k);
        if (!prev || prev.distance > distance) {
          best.set(k, {
            claimId: m.claimId,
            receiptId: m.receiptId,
            fileId: m.fileId,
            page: m.page,
            ownReceiptId: p.receiptId,
            ownFileId: p.fileId,
            ownPage: p.page,
            distance,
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

  const status: "done" | "partial" = chunksTruncated > 0 || own.length < pagesTotal ? "partial" : "done";
  const detail: ScanDetail = {
    round,
    status,
    pagesTotal,
    pagesFingerprinted: own.length,
    chunksRead: chunkCache.size,
    chunksTruncated,
    membersRead,
    error: null,
    at: now,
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
