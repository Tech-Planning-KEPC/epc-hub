// cleanupJobs tasks (design.md 7.4, 6.5, 6.6 영수증 처리, 6.8 보관과 정리, 6.9.8 초안 정리와 업로드, 10.4 보관 기간).
import { fpMemberRefsOfFile } from "../duplicates/fpVersions";
import type { DocumentReference, DocumentSnapshot, QueryDocumentSnapshot } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { FieldPath } from "firebase-admin/firestore";
import { bucket, db, Timestamp } from "../lib/firebase";
import { fpChunks, fpMemberIdOf, memberIdOf, metaKeyOf, refs as dupRefs } from "../duplicates/keys";
import { syncFingerprintMembers } from "../duplicates/scan";
import type { Claim, ClaimFile, ReceiptEntry } from "../shared/types";
import { DAY_MS } from "./days";
import { eachIsolated, PartialFailure, type JobCtx, type Task } from "./runner";
import { purgeOcrStatEvents } from "../ocr/stats";

/** A submit lock counts as live until this long after its expiresAt (a commit can never be that late). */
export const LOCK_MARGIN_MS = 10 * 60_000;
export const MAIL_RETENTION_DAYS = 90;
/** 6.8: members of cancelled claims are removed once the restore window (30 days) is over. */
export const DUP_PURGE_AFTER_DAYS = 30;
/** Cancelled claims are looked at for this many days after the purge deadline (later ones were done already). */
export const DUP_PURGE_WINDOW_DAYS = 90;
export const RETENTION_YEARS = 7;

const PAGE = 200;
const MAX_PAGES = 50;

interface DraftLike {
  kind?: string;
  uid?: string;
  claimId?: string;
  lock?: { lockId: string; expiresAt: Timestamp } | null;
  expiresAt?: Timestamp;
}

const lockLive = (lock: DraftLike["lock"], nowMs: number) => !!lock && lock.expiresAt.toMillis() + LOCK_MARGIN_MS > nowMs;
const isGone = (e: any) => Number(e?.code) === 404 || Number(e?.code) === 412;

async function deleteObject(name: string, generation: string | number | undefined): Promise<boolean> {
  try {
    await bucket()
      .file(name)
      .delete(generation !== undefined ? { ifGenerationMatch: generation as any } : {});
    return true;
  } catch (e) {
    if (isGone(e)) return false; // already gone, or replaced since we read it
    throw e;
  }
}

// ---------- stray archived copies (6.5/6.6: 경합에서 진 보관 사본) ----------

/**
 * Delete claims/{claimId}/files/{fileId}/{lockId} objects that no committed file doc points to and whose lock is
 * not held by any draft right now. Only the generation that was listed is deleted (ifGenerationMatch).
 *
 * Order matters (a submit/resubmit commit creates the file doc and clears the draft lock in one transaction):
 * objects are listed first, then the live locks are read, then the file docs. A commit that lands before the
 * file-doc read is seen through its file doc; one that lands after it was still holding its lock when the locks
 * were read (the object was copied under that lock before it was listed). The file doc is read once more right
 * before each delete as a second guard.
 */
export async function cleanStrayCopies(claimId: string, nowMs: number): Promise<number> {
  const [objects] = await bucket().getFiles({ prefix: `claims/${claimId}/files/` });
  const parsed = objects
    .map((o) => ({ o, parts: o.name.split("/") }))
    .filter(({ parts }) => parts.length === 5 && parts[0] === "claims" && parts[2] === "files" && parts[3] && parts[4]);
  if (!parsed.length) return 0;
  const drafts = await db.collection("drafts").where("claimId", "==", claimId).get();
  const liveLocks = new Set(
    drafts.docs.map((d) => d.data() as DraftLike).filter((d) => lockLive(d.lock, nowMs)).map((d) => d.lock!.lockId),
  );
  const fileRef = (fileId: string) => db.doc(`claims/${claimId}/files/${fileId}`);
  const fileIds = [...new Set(parsed.map((p) => p.parts[3]))];
  const fileSnaps = await db.getAll(...fileIds.map(fileRef));
  const committedPath = new Map(fileSnaps.map((s) => [s.id, s.exists ? String(s.get("path") ?? "") : null]));
  let deleted = 0;
  for (const { o, parts } of parsed) {
    if (liveLocks.has(parts[4])) continue;
    if (committedPath.get(parts[3]) === o.name) continue;
    const again = await fileRef(parts[3]).get();
    if (again.exists && String(again.get("path") ?? "") === o.name) continue;
    if (await deleteObject(o.name, o.metadata.generation)) deleted++;
  }
  return deleted;
}

// ---------- expired drafts (all kinds) with their subcollections and uploads (6.9.8 초안 정리와 업로드) ----------

export interface DraftCleanupCounts {
  expired: number;
  deleted: number;
  skippedLocked: number;
  uploadsDeleted: number;
  slotsDeleted: number;
  /** Docs of other draft subcollections (ocr runs, usage, consent, ...). */
  subDocsDeleted: number;
  strayCopiesDeleted: number;
  failed: number;
}

/** Subcollection docs are deleted in batches of this size (Firestore allows 500 writes per batch). */
const SUB_BATCH = 400;

/**
 * Step 1: the transition transaction. Re-reads expiry and the submit lock; a live lock, or one that expired less than
 * LOCK_MARGIN_MS ago, means "skip this time". Otherwise the draft becomes "cleaning" (a draft already cleaning resumes).
 */
async function markCleaning(ref: DocumentReference, nowMs: number): Promise<"cleaning" | "gone" | "notExpired" | "locked"> {
  return db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data() as (DraftLike & { status?: string }) | undefined;
    if (!cur) return "gone";
    if (cur.status === "cleaning") return "cleaning";
    if ((cur.expiresAt?.toMillis() ?? 0) > nowMs) return "notExpired";
    if (lockLive(cur.lock, nowMs)) return "locked";
    tx.update(ref, { status: "cleaning", cleaningFrom: cur.status ?? null, cleaningStartedAt: Timestamp.fromMillis(nowMs) });
    return "cleaning";
  });
}

async function deleteUploadsUnder(prefix: string): Promise<{ deleted: number; left: number }> {
  const [objects] = await bucket().getFiles({ prefix });
  let deleted = 0;
  for (const o of objects) if (await deleteObject(o.name, o.metadata.generation)) deleted++;
  return { deleted, left: objects.length - deleted };
}

/** Delete every doc of one subcollection (and anything nested under those docs) in batches. */
async function deleteCollectionDocs(col: FirebaseFirestore.CollectionReference): Promise<number> {
  let n = 0;
  for (;;) {
    const page = await col.limit(SUB_BATCH).get();
    if (page.empty) return n;
    for (const d of page.docs) {
      const nested = await d.ref.listCollections();
      for (const c of nested) n += await deleteCollectionDocs(c);
    }
    const b = db.batch();
    page.docs.forEach((d) => b.delete(d.ref));
    await b.commit();
    n += page.size;
    if (page.size < SUB_BATCH) return n;
  }
}

/**
 * Steps 2-5 for one expired draft. Every step is safe to resume: the next run finds the draft in "cleaning" and
 * continues with the same protections (live locks and committed claim files / archived copies are never deleted).
 */
async function cleanDraft(snap: QueryDocumentSnapshot, nowMs: number, out: DraftCleanupCounts) {
  const draftId = snap.id;
  const state = await markCleaning(snap.ref, nowMs);
  if (state === "locked") {
    out.skippedLocked++;
    return;
  }
  if (state !== "cleaning") return;
  // From here on every claimant path and the Storage rules refuse this draft.
  const d = snap.data() as DraftLike;
  // Stray copies first: the draft (and its claim id) must still exist if this run stops half way.
  // Only drafts that can upload (new/revision) have stray copies; lookup drafts have no claim id and no slots.
  if (d.claimId && ["new", "revision"].includes(d.kind ?? "new")) out.strayCopiesDeleted += await cleanStrayCopies(d.claimId, nowMs);
  const prefix = d.uid ? `uploads/${d.uid}/${draftId}/` : null;
  if (prefix) out.uploadsDeleted += (await deleteUploadsUnder(prefix)).deleted;

  // Subcollections (slots, ocr, ...): Firestore keeps them when the parent is deleted, so they go first.
  for (const col of await snap.ref.listCollections()) {
    const n = await deleteCollectionDocs(col);
    if (col.id === "slots") out.slotsDeleted += n;
    else out.subDocsDeleted += n;
  }

  // Final check right before finishing: an upload that started before "cleaning" may have landed meanwhile.
  if (prefix) {
    const again = await deleteUploadsUnder(prefix);
    out.uploadsDeleted += again.deleted;
    const [left] = await bucket().getFiles({ prefix, maxResults: 1 });
    if (left.length) throw new Error("uploads_left"); // resumed by the next run
  }

  // Parent last.
  const deleted = await db.runTransaction(async (tx) => {
    const cur = (await tx.get(snap.ref)).data() as { status?: string } | undefined;
    if (!cur || cur.status !== "cleaning") return false;
    tx.delete(snap.ref);
    return true;
  });
  if (deleted) out.deleted++;
}

export async function cleanupExpiredDrafts(ctx: JobCtx): Promise<DraftCleanupCounts> {
  const r = await cleanupExpiredDraftsBatch(ctx, {});
  if (r.out.failed) throw new PartialFailure(`${r.out.failed} draft(s) could not be cleaned`, r.out);
  return r.out;
}

/**
 * Expired drafts in (expiresAt, id) order from `cursor` ("<expiresAtMs>:<draftId>"), at most `cap` drafts (default:
 * up to MAX_PAGES pages). Returns the resume point; done = nothing left after it (cleanupJobs step, 7.5.1 E).
 */
export async function cleanupExpiredDraftsBatch(
  ctx: JobCtx,
  opts: { cap?: number; cursor?: string | null; deadlineMs?: number },
): Promise<{ out: DraftCleanupCounts; done: boolean; cursor: string | null }> {
  const out: DraftCleanupCounts = {
    expired: 0,
    deleted: 0,
    skippedLocked: 0,
    uploadsDeleted: 0,
    slotsDeleted: 0,
    subDocsDeleted: 0,
    strayCopiesDeleted: 0,
    failed: 0,
  };
  const cap = opts.cap ?? PAGE * MAX_PAGES;
  let cursor = opts.cursor ?? null;
  for (;;) {
    if (out.expired >= cap || (opts.deadlineMs !== undefined && Date.now() >= opts.deadlineMs)) return { out, done: false, cursor };
    let q = db
      .collection("drafts")
      .where("expiresAt", "<=", Timestamp.fromMillis(ctx.nowMs))
      .orderBy("expiresAt")
      .orderBy(FieldPath.documentId())
      .limit(Math.min(PAGE, cap - out.expired));
    if (cursor) {
      const i = cursor.indexOf(":");
      q = q.startAfter(Timestamp.fromMillis(Number(cursor.slice(0, i))), cursor.slice(i + 1));
    }
    const snap = await q.get();
    if (snap.empty) return { out, done: true, cursor };
    const last = snap.docs[snap.size - 1];
    out.expired += snap.size;
    out.failed += await eachIsolated(snap.docs, (d) => cleanDraft(d, ctx.nowMs, out), (d, e) =>
      logger.warn("draft cleanup failed", { draftId: d.id, error: e instanceof Error ? e.message : String(e) }),
    );
    cursor = `${(last.get("expiresAt") as Timestamp).toMillis()}:${last.id}`;
    if (snap.size < Math.min(PAGE, cap - out.expired + snap.size)) return { out, done: true, cursor };
  }
}

// ---------- monthly orphan sweep (6.9.8): draft subcollection docs whose parent draft is gone ----------

/** Draft subcollections the sweep looks at (collection-group names used only under drafts/{id}). */
export const DRAFT_SUBCOLLECTIONS = ["slots", "ocr"] as const;

const orphanMarkerRef = (month: string) => db.doc(`jobMarkers/draft_orphans:${month}`);

/** Delete docs of drafts/{id}/{slots|ocr} whose parent draft no longer exists. Re-checks the parent before each delete. */
export async function sweepDraftOrphans(): Promise<Record<string, number>> {
  const out: Record<string, number> = { scanned: 0 };
  for (const name of DRAFT_SUBCOLLECTIONS) {
    let deleted = 0;
    let cursor: QueryDocumentSnapshot | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      let q = db.collectionGroup(name).orderBy(FieldPath.documentId()).limit(PAGE * 2);
      if (cursor) q = q.startAfter(cursor);
      const snap = await q.get();
      if (snap.empty) break;
      cursor = snap.docs[snap.size - 1];
      out.scanned += snap.size;
      // Only drafts/{draftId}/{name}/{docId}.
      const mine = snap.docs.filter((d) => d.ref.parent.parent?.parent.id === "drafts" && !d.ref.parent.parent.parent.parent);
      const parents = [...new Map(mine.map((d) => [d.ref.parent.parent!.path, d.ref.parent.parent!])).values()];
      const parentSnaps = parents.length ? await db.getAll(...parents) : [];
      const missing = new Set(parentSnaps.filter((p) => !p.exists).map((p) => p.ref.path));
      for (const d of mine) {
        const parent = d.ref.parent.parent!;
        if (!missing.has(parent.path)) continue;
        if ((await parent.get()).exists) continue; // second guard
        await db.recursiveDelete(d.ref);
        deleted++;
      }
      if (snap.size < PAGE * 2) break;
    }
    out[name] = deleted;
  }
  return out;
}

/** Runs from the daily cleanup once per Pacific month (a missed day is picked up the next day). */
export async function cleanupDraftOrphansMonthly(ctx: JobCtx) {
  const month = ctx.today.slice(0, 7);
  const marker = orphanMarkerRef(month);
  if ((await marker.get()).exists) return { skipped: true, month };
  const counts = await sweepDraftOrphans();
  await marker.set({ kind: "draft_orphans", month, counts, at: Timestamp.now() });
  return { skipped: false, month, ...counts };
}

// ---------- docs past expiresAt ----------

// draftRequests: createDraft's idempotency keys (8.1 첫 화면), expiring with their draft.
// ocrQuota: auto-read counters, expiresAt = creation + 40 days (6.9.8; drafts/{id}/ocr/* go with the draft above).
export const EXPIRING_COLLECTIONS = ["submitDecisions", "claimantLimits", "verifiedDevices", "rateLimits", "draftRequests", "ocrQuota", "signatureOperations", "signatureQuotas"] as const;

/** Delete docs whose expiresAt has passed; each delete is conditioned on the doc being unchanged since read. */
async function deleteWithPrecondition(docs: QueryDocumentSnapshot[]): Promise<number> {
  let deleted = 0;
  const w = db.bulkWriter();
  w.onWriteError(() => false); // a doc refreshed meanwhile (e.g. a rate-limit window) is left alone
  for (const d of docs) {
    w.delete(d.ref, { lastUpdateTime: d.updateTime })
      .then(() => deleted++)
      .catch(() => undefined);
  }
  await w.close();
  return deleted;
}

export async function cleanupExpiredRecords(ctx: JobCtx) {
  const out: Record<string, number> = {};
  for (const col of EXPIRING_COLLECTIONS) {
    let n = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const snap = await db.collection(col).where("expiresAt", "<=", Timestamp.fromMillis(ctx.nowMs)).limit(PAGE * 2).get();
      if (snap.empty) break;
      const del = await deleteWithPrecondition(snap.docs);
      n += del;
      if (snap.size < PAGE * 2 || del === 0) break;
    }
    out[col] = n;
  }
  return out;
}

// ---------- old mail (10.4: 발송 작업 90일) ----------

async function deleteOlderThan(
  col: string,
  cutoff: Timestamp,
  keep?: (d: QueryDocumentSnapshot) => boolean,
  field = "createdAt",
): Promise<number> {
  let n = 0;
  let cursor: QueryDocumentSnapshot | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    let q = db.collection(col).where(field, "<=", cutoff).orderBy(field).limit(PAGE * 2);
    if (cursor) q = q.startAfter(cursor);
    const snap = await q.get();
    if (snap.empty) break;
    cursor = snap.docs[snap.size - 1];
    n += await deleteWithPrecondition(snap.docs.filter((d) => !keep?.(d)));
    if (snap.size < PAGE * 2) break;
  }
  return n;
}

/**
 * mailJobs older than 90 days; also their mail events (except ones still pending expansion), and finished
 * jobRuns records older than 90 days.
 */
export async function cleanupOldMail(ctx: JobCtx) {
  const cutoff = Timestamp.fromMillis(ctx.nowMs - MAIL_RETENTION_DAYS * DAY_MS);
  const mailJobs = await deleteOlderThan("mailJobs", cutoff);
  const mailEvents = await deleteOlderThan("mailEvents", cutoff, (d) => d.get("status") === "pending");
  const jobRuns = await deleteOlderThan("jobRuns", cutoff, (d) => d.get("status") === "running" || d.id.startsWith("cleanup-"), "startedAt");
  // cleanupJobs date records (jobRuns/cleanup-{date}) go with their steps subcollection.
  let cleanupRuns = 0;
  const old = await db.collection("jobRuns").where("startedAt", "<=", cutoff).orderBy("startedAt").limit(PAGE).get();
  for (const d of old.docs) {
    if (!d.id.startsWith("cleanup-")) continue;
    await db.recursiveDelete(d.ref);
    cleanupRuns++;
  }
  return { mailJobs, mailEvents, jobRuns, cleanupRuns };
}

// ---------- duplicate reservations of claims cancelled more than 30 days ago (6.8 보관과 정리) ----------

const purgeMarkerRef = (claimId: string, closedAtMs: number) => db.doc(`jobMarkers/dup_purge:${claimId}:${closedAtMs}`);

const sameCancel = (c: Claim | undefined, closedAtMs: number) =>
  !!c && c.status === "cancelled" && c.closedAt?.toMillis?.() === closedAtMs;

type Kind = "meta" | "hash" | "fp" | "ledger";

/**
 * Remove this claim's released reservation records: receiptMetaKeys members (every round's receipts),
 * receiptFileHashes still owned by this claim, fingerprint index members, and the released ledger.
 * Summary docs (activeCount/version) stay. Each chunk re-checks in a transaction that the claim is still the same
 * cancelled claim, so a claim restored meanwhile is never touched.
 */
export async function purgeCancelledClaimReservations(claimId: string, closedAtMs: number): Promise<Record<Kind, number>> {
  const deleted: Record<Kind, number> = { meta: 0, hash: 0, fp: 0, ledger: 0 };
  const claimRef = db.doc(`claims/${claimId}`);
  const claim = (await claimRef.get()).data() as Claim | undefined;
  if (!sameCancel(claim, closedAtMs)) return deleted;

  // Fingerprint members of a cancelled claim should already be released; make sure (idempotent) before deleting.
  await syncFingerprintMembers(claimId);

  const [roundSnaps, fileSnaps] = await Promise.all([claimRef.collection("rounds").get(), claimRef.collection("files").get()]);
  const entries: ReceiptEntry[] = [...(claim!.entries ?? []), ...roundSnaps.docs.flatMap((r) => (r.get("entries") as ReceiptEntry[]) ?? [])];
  const targets = new Map<string, { ref: DocumentReference; kind: Kind }>();
  const add = (ref: DocumentReference, kind: Kind) => targets.set(ref.path, { ref, kind });
  for (const e of entries) add(dupRefs.member(metaKeyOf(e.receiptDate, e.receiptAmountCents), memberIdOf(claimId, e.receiptId)), "meta");
  for (const s of fileSnaps.docs) {
    const f = s.data() as ClaimFile;
    if (f.originalSha256) add(dupRefs.fileHash(f.originalSha256), "hash");
    // Every fingerprint version (dh1 and dh2, 6.11) of this file.
    for (const ref of fpMemberRefsOfFile(claimId, s.id, f as any)) add(ref, "fp");
  }

  const list = [...targets.values()];
  for (let i = 0; i < list.length; i += 100) {
    const chunk = list.slice(i, i + 100);
    await db.runTransaction(async (tx) => {
      const c = (await tx.get(claimRef)).data() as Claim | undefined;
      if (!sameCancel(c, closedAtMs)) throw new Error("claim_changed");
      const snaps: DocumentSnapshot[] = await tx.getAll(...chunk.map((t) => t.ref));
      snaps.forEach((s, j) => {
        if (!s.exists || s.get("status") !== "released") return;
        const owner = s.get("claimId") as string | undefined;
        const kind = chunk[j].kind;
        // File hashes can be re-reserved by another claim after release: only delete our own record.
        if (kind === "hash" ? owner !== claimId : owner !== undefined && owner !== claimId) return;
        tx.delete(s.ref);
        deleted[kind]++;
      });
    });
  }
  await db.runTransaction(async (tx) => {
    const c = (await tx.get(claimRef)).data() as Claim | undefined;
    const l = await tx.get(dupRefs.ledger(claimId));
    if (!sameCancel(c, closedAtMs) || !l.exists || l.get("status") !== "released") return;
    tx.delete(l.ref);
    deleted.ledger++;
  });
  return deleted;
}

export async function cleanupCancelledDuplicates(ctx: JobCtx) {
  const upper = ctx.nowMs - DUP_PURGE_AFTER_DAYS * DAY_MS;
  const lower = upper - DUP_PURGE_WINDOW_DAYS * DAY_MS;
  const snap = await db
    .collection("claims")
    .where("status", "==", "cancelled")
    .where("closedAt", "<=", Timestamp.fromMillis(upper))
    .where("closedAt", ">", Timestamp.fromMillis(lower))
    .get();
  const out = { candidates: snap.size, purged: 0, alreadyDone: 0, meta: 0, hash: 0, fp: 0, ledger: 0, failed: 0 };
  out.failed = await eachIsolated(snap.docs, async (d) => {
    const closedAtMs = (d.get("closedAt") as Timestamp).toMillis();
    const marker = purgeMarkerRef(d.id, closedAtMs);
    if ((await marker.get()).exists) {
      out.alreadyDone++;
      return;
    }
    const r = await purgeCancelledClaimReservations(d.id, closedAtMs);
    out.meta += r.meta;
    out.hash += r.hash;
    out.fp += r.fp;
    out.ledger += r.ledger;
    await marker.set({ kind: "dup_purge", claimId: d.id, counts: r, at: Timestamp.now() });
    out.purged++;
  });
  if (out.failed) throw new PartialFailure(`${out.failed} cancelled claim(s) could not be purged`, out);
  return out;
}

// ---------- claim deletion (10.4 retention; 6.10 duplicateRefs) ----------

/**
 * Subcollections that belong to a claim and go with it when the claim is deleted after its retention period.
 * duplicateRefs (6.10, server-only own-duplicate refs per round) is part of this scope.
 */
export const CLAIM_SUBCOLLECTIONS = ["files", "rounds", "events", "private", "finance", "duplicateRefs", "approvalProofs"] as const;

/**
 * Delete one ended claim with every subcollection (recursively, so rounds/{n}/private too). Not scheduled: the
 * 7-year retention deletion waits for an operator-confirmed policy (retentionCandidates below only reports).
 * Refuses claims that have not ended. Storage objects and reservations are separate steps of that policy.
 */
export async function purgeClaimDocuments(claimId: string): Promise<{ deleted: boolean; subcollections: Record<string, number> }> {
  const ref = db.doc(`claims/${claimId}`);
  const c = (await ref.get()).data() as Claim | undefined;
  if (!c) return { deleted: false, subcollections: {} };
  if (c.status !== "deposited" && c.status !== "cancelled") throw new Error("claim_not_ended");
  const subcollections: Record<string, number> = {};
  for (const name of CLAIM_SUBCOLLECTIONS) {
    const col = ref.collection(name);
    subcollections[name] = (await col.count().get()).data().count;
    await db.recursiveDelete(col);
  }
  await db.recursiveDelete(ref);
  return { deleted: true, subcollections };
}

// ---------- 7-year retention (10.4): report only, nothing is deleted ----------

/**
 * Claims that ended (deposited or cancelled) more than 7 years ago. Deleting them (and their files, events,
 * payments, reservations and backups) needs an operator-confirmed policy first, so this only counts and logs.
 */
export async function retentionCandidates(ctx: JobCtx) {
  const cutoff = new Date(ctx.nowMs);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - RETENTION_YEARS);
  const out: Record<string, number | string[]> = {};
  const sample: string[] = [];
  for (const status of ["deposited", "cancelled"]) {
    const q = db.collection("claims").where("status", "==", status).where("closedAt", "<=", Timestamp.fromDate(cutoff));
    out[status] = (await q.count().get()).data().count;
    if ((out[status] as number) > 0 && sample.length < 20) {
      (await q.limit(20 - sample.length).get()).docs.forEach((d) => sample.push(d.id));
    }
  }
  out.sample = sample;
  if (sample.length) logger.info("retention: claims past 7 years (not deleted; policy needs operator confirmation)", out);
  return out;
}

// ---------- auto-read statistics events: processed ones are deleted 90 days after processing (6.9.7) ----------

export async function purgeProcessedOcrStatEvents(ctx: JobCtx) {
  return purgeOcrStatEvents(ctx.nowMs);
}

export const CLEANUP_TASKS: Task[] = [
  { name: "expiredDrafts", run: cleanupExpiredDrafts },
  { name: "draftOrphans", run: cleanupDraftOrphansMonthly },
  { name: "expiredRecords", run: cleanupExpiredRecords },
  { name: "oldMail", run: cleanupOldMail },
  { name: "cancelledDuplicates", run: cleanupCancelledDuplicates },
  { name: "retentionCandidates", run: retentionCandidates },
  { name: "ocrStatEvents", run: purgeProcessedOcrStatEvents },
];
