// cleanupJobs (design 7.4, 6.5/6.6 보관 사본, 6.8 보관과 정리, 10.4).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentReference } from "firebase-admin/firestore";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import {
  CLEANUP_TASKS,
  cleanStrayCopies,
  cleanupCancelledDuplicates,
  cleanupDraftOrphansMonthly,
  cleanupExpiredDrafts,
  LOCK_MARGIN_MS,
  cleanupExpiredRecords,
  cleanupOldMail,
  retentionCandidates,
} from "../../src/jobs/cleanup";
import { runJob } from "../../src/jobs/runner";
import { resetEmulators } from "../helpers";
import { ago, clearStorage, ctxAt, DAY, NOW, seedClaim, seedReservations } from "./fixtures";

const put = (path: string) => bucket().file(path).save(Buffer.from(path), { resumable: false, contentType: "image/jpeg" });
const exists = async (path: string) => (await bucket().file(path).exists())[0];
const has = async (path: string) => (await db.doc(path).get()).exists;

async function seedDraft(
  id: string,
  o: { expiresAt: Timestamp; lock?: { lockId: string; expiresAt: Timestamp } | null; kind?: string; claimId?: string; uid?: string; status?: string },
) {
  await db.doc(`drafts/${id}`).set({
    kind: o.kind ?? "new",
    uid: o.uid ?? "anon-1",
    claimId: o.claimId ?? "c1",
    baseRound: null,
    status: o.status ?? "open",
    version: 3,
    lock: o.lock ?? null,
    createdAt: Timestamp.fromMillis(o.expiresAt.toMillis() - 2 * DAY),
    expiresAt: o.expiresAt,
  });
  await db.doc(`drafts/${id}/slots/s1`).set({ uid: o.uid ?? "anon-1", draftId: id, maxBytes: 1000, allowedTypes: ["image/jpeg"], expiresAt: o.expiresAt, status: "open" });
}

describe("cleanupJobs", () => {
  beforeEach(async () => {
    await resetEmulators();
    await clearStorage();
  });

  it("deletes expired drafts with slots and uploads and stray copies; skips locked drafts, committed and locked copies", async () => {
    const now = Date.now();
    const past = Timestamp.fromMillis(now - 3600_000);
    // d1: expired, no lock. d2: live draft of the same claim holding lock l_live. d3: expired but lock unexpired.
    await seedDraft("d1", { expiresAt: past });
    await seedDraft("d2", { expiresAt: Timestamp.fromMillis(now + DAY), lock: { lockId: "l_live", expiresAt: Timestamp.fromMillis(now + 600_000) } });
    await seedDraft("d3", { expiresAt: past, uid: "anon-3", claimId: "c3", lock: { lockId: "l_d3", expiresAt: Timestamp.fromMillis(now + 300_000) } });
    // d4: expired revision draft whose lock expired long ago.
    await seedDraft("d4", { expiresAt: past, kind: "revision", lock: { lockId: "l_old4", expiresAt: Timestamp.fromMillis(now - 2 * 3600_000) } });

    await put("uploads/anon-1/d1/s1");
    await put("uploads/anon-1/d1/s2");
    await put("uploads/anon-1/d2/s1");
    await put("uploads/anon-3/d3/s1");
    await put("claims/c1/files/f1/l_old"); // stray (no files doc)
    await put("claims/c1/files/f2/l_commit"); // committed
    await put("claims/c1/files/f2/l_lost"); // lost the race for f2
    await put("claims/c1/files/f3/l_live"); // held by d2's live lock
    await put("claims/c3/files/f9/l_d3"); // d3 is skipped entirely
    await db.doc("claims/c1/files/f2").set({ fileId: "f2", path: "claims/c1/files/f2/l_commit", generation: "1" });

    const r = await cleanupExpiredDrafts({ nowMs: now, today: "x" });
    expect(r).toMatchObject({ expired: 3, deleted: 2, skippedLocked: 1, uploadsDeleted: 2, failed: 0 });
    expect(r.strayCopiesDeleted).toBe(2);

    expect(await has("drafts/d1")).toBe(false);
    expect(await has("drafts/d1/slots/s1")).toBe(false);
    expect(await has("drafts/d4")).toBe(false);
    expect(await has("drafts/d2")).toBe(true);
    expect(await has("drafts/d3")).toBe(true);
    expect(await has("drafts/d3/slots/s1")).toBe(true);
    expect(await exists("uploads/anon-1/d1/s1")).toBe(false);
    expect(await exists("uploads/anon-1/d1/s2")).toBe(false);
    expect(await exists("uploads/anon-1/d2/s1")).toBe(true);
    expect(await exists("uploads/anon-3/d3/s1")).toBe(true);
    expect(await exists("claims/c1/files/f1/l_old")).toBe(false);
    expect(await exists("claims/c1/files/f2/l_lost")).toBe(false);
    expect(await exists("claims/c1/files/f2/l_commit")).toBe(true);
    expect(await exists("claims/c1/files/f3/l_live")).toBe(true);
    expect(await exists("claims/c3/files/f9/l_d3")).toBe(true);

    // Idempotent re-run.
    const r2 = await cleanupExpiredDrafts({ nowMs: now, today: "x" });
    expect(r2).toMatchObject({ expired: 1, deleted: 0, skippedLocked: 1, strayCopiesDeleted: 0 });
  });

  describe("stray copies vs a commit landing mid-scan", () => {
    afterEach(() => vi.restoreAllMocks());

    // R2 holds lock L2 and has copied claims/c1/files/F/L2; its resubmit commit creates files/F and clears the lock.
    async function seedRace(now: number) {
      await seedDraft("r1", { expiresAt: Timestamp.fromMillis(now - 3600_000), kind: "revision" });
      await seedDraft("r2", { expiresAt: Timestamp.fromMillis(now + DAY), kind: "revision", lock: { lockId: "L2", expiresAt: Timestamp.fromMillis(now + 300_000) } });
      await put("claims/c1/files/F/L2");
      await put("claims/c1/files/G/stray");
    }
    const commit = async () => {
      await db.doc("claims/c1/files/F").set({ fileId: "F", path: "claims/c1/files/F/L2", generation: "1" });
      await db.doc("drafts/r2").update({ lock: null, status: "submitted" });
    };

    it("a commit just before the lock read is seen through the file doc", async () => {
      const now = Date.now();
      await seedRace(now);
      const realCollection = db.collection.bind(db);
      let fired = false;
      vi.spyOn(db, "collection").mockImplementation((path: string) => {
        const c = realCollection(path);
        if (path !== "drafts") return c;
        const realWhere = c.where.bind(c) as (...a: any[]) => any;
        (c as any).where = (...args: any[]) => {
          const q = realWhere(...args);
          const realGet = q.get.bind(q);
          q.get = async () => {
            if (!fired) {
              fired = true;
              await commit();
            }
            return realGet();
          };
          return q;
        };
        return c;
      });
      expect(await cleanStrayCopies("c1", now)).toBe(1);
      expect(fired).toBe(true);
      expect(await exists("claims/c1/files/F/L2")).toBe(true);
      expect(await exists("claims/c1/files/G/stray")).toBe(false);
    });

    it("a commit just after the file-doc read is still covered by the lock read before it", async () => {
      const now = Date.now();
      await seedRace(now);
      const realGetAll = db.getAll.bind(db);
      let fired = false;
      vi.spyOn(db, "getAll").mockImplementation(async (...refs: any[]) => {
        const res = await realGetAll(...refs);
        if (!fired) {
          fired = true;
          await commit();
        }
        return res;
      });
      expect(await cleanStrayCopies("c1", now)).toBe(1);
      expect(fired).toBe(true);
      expect(await exists("claims/c1/files/F/L2")).toBe(true);
      expect(await exists("claims/c1/files/G/stray")).toBe(false);
    });
  });

  it("deletes expired temporary records, including signature operations and quotas", async () => {
    const past = Timestamp.fromMillis(Date.now() - 1000);
    const future = Timestamp.fromMillis(Date.now() + DAY);
    for (const col of ["submitDecisions", "claimantLimits", "verifiedDevices", "rateLimits", "draftRequests", "signatureOperations", "signatureQuotas"]) {
      await db.doc(`${col}/old`).set({ expiresAt: past });
      await db.doc(`${col}/new`).set({ expiresAt: future });
    }
    await db.doc("drafts/untouched").set({ expiresAt: Timestamp.fromMillis(Date.now() + DAY) });
    const r = await cleanupExpiredRecords({ nowMs: Date.now(), today: "x" });
    expect(r).toEqual({ submitDecisions: 1, claimantLimits: 1, verifiedDevices: 1, rateLimits: 1, draftRequests: 1, ocrQuota: 0, signatureOperations: 1, signatureQuotas: 1 });
    for (const col of ["submitDecisions", "claimantLimits", "verifiedDevices", "rateLimits", "draftRequests", "signatureOperations", "signatureQuotas"]) {
      expect(await has(`${col}/old`)).toBe(false);
      expect(await has(`${col}/new`)).toBe(true);
    }
  });

  it("deletes mail jobs, non-pending mail events and job runs older than 90 days", async () => {
    await db.doc("mailJobs/old").set({ status: "sent", createdAt: ago(91) });
    await db.doc("mailJobs/recent").set({ status: "failed", createdAt: ago(89) });
    await db.doc("mailEvents/old").set({ status: "expanded", createdAt: ago(91) });
    await db.doc("mailEvents/oldPending").set({ status: "pending", createdAt: ago(91) });
    await db.doc("mailEvents/recent").set({ status: "expanded", createdAt: ago(10) });
    await db.doc("jobRuns/dailyJobs-old").set({ job: "dailyJobs", status: "done", startedAt: ago(91) });
    await db.doc("jobRuns/dailyJobs-recent").set({ job: "dailyJobs", status: "done", startedAt: ago(5) });
    expect(await cleanupOldMail(ctxAt())).toEqual({ mailJobs: 1, mailEvents: 1, jobRuns: 1, cleanupRuns: 0 });
    expect(await has("jobRuns/dailyJobs-recent")).toBe(true);
    expect(await has("mailJobs/old")).toBe(false);
    expect(await has("mailJobs/recent")).toBe(true);
    expect(await has("mailEvents/old")).toBe(false);
    expect(await has("mailEvents/oldPending")).toBe(true);
    expect(await has("mailEvents/recent")).toBe(true);
  });

  it("purges released reservations of claims cancelled more than 30 days ago, once, and never another claim's", async () => {
    // Old cancelled claim with released reservations, a fingerprinted file, and a removed receipt in round 1.
    await seedClaim("cx", { status: "cancelled", round: 2, closedAt: ago(31) });
    await db.doc("claims/cx/rounds/1").set({
      round: 1,
      entries: [{ receiptId: "r0", receiptDate: "2026-10-01", receiptAmountCents: 500, fileIds: ["f0"] }],
    });
    const { sha, metaKey } = await seedReservations("cx");
    await db.doc(`receiptFileHashes/${sha}`).update({ status: "released" });
    await db.doc(`receiptMetaKeys/${metaKey}/members/cx_r1`).update({ status: "released" });
    await db.doc("receiptMetaKeys/2026-10-01_500/members/cx_r0").set({ claimId: "cx", receiptId: "r0", status: "released" });
    await db.doc("receiptReservations/cx").update({ status: "released" });
    await db.doc("claims/cx/files/f1").set({ fileId: "f1", originalSha256: sha, generation: "7", fingerprintAlgo: "dh1", fingerprints: ["0123456789abcdef"] });
    // Hash of f0 was re-reserved by another claim after cx released it: must stay.
    await db.doc("claims/cx/files/f0").set({ fileId: "f0", originalSha256: "sha-shared", generation: "3" });
    await db.doc("receiptFileHashes/sha-shared").set({ claimId: "other", receiptId: "r1", fileId: "f1", status: "active" });

    // Recently cancelled (restore window still open) and restored-to-rejected claims are left alone.
    await seedClaim("cy", { status: "cancelled", closedAt: ago(10) });
    await seedReservations("cy", { sha: "sha-cy", metaKey: "2026-11-02_12000" });

    const r = await cleanupCancelledDuplicates(ctxAt());
    expect(r).toMatchObject({ candidates: 1, purged: 1, meta: 2, hash: 1, fp: 4, ledger: 1, failed: 0 });
    expect(await has(`receiptFileHashes/${sha}`)).toBe(false);
    expect(await has(`receiptMetaKeys/${metaKey}/members/cx_r1`)).toBe(false);
    expect(await has("receiptMetaKeys/2026-10-01_500/members/cx_r0")).toBe(false);
    expect(await has("receiptReservations/cx")).toBe(false);
    expect(await has(`receiptMetaKeys/${metaKey}`)).toBe(true); // summary (version) stays
    expect(await has("receiptFileHashes/sha-shared")).toBe(true);
    for (const [n, chunk] of ["0123", "4567", "89ab", "cdef"].entries()) {
      expect(await has(`receiptFingerprints/dh1_${n}_${chunk}/members/cx_f1_1_7`)).toBe(false);
    }
    expect(await has("receiptReservations/cy")).toBe(true);
    expect(await has("receiptFileHashes/sha-cy")).toBe(true);

    const again = await cleanupCancelledDuplicates(ctxAt());
    expect(again).toMatchObject({ candidates: 1, purged: 0, alreadyDone: 1 });
  });

  it("only reports (never deletes) claims closed more than 7 years ago", async () => {
    const eightYears = Timestamp.fromMillis(NOW - 8 * 366 * DAY);
    await seedClaim("old1", { status: "deposited", closedAt: eightYears });
    await seedClaim("old2", { status: "cancelled", closedAt: eightYears });
    await seedClaim("young", { status: "deposited", closedAt: ago(100) });
    const r = await retentionCandidates(ctxAt());
    expect(r).toMatchObject({ deposited: 1, cancelled: 1 });
    expect((r.sample as string[]).sort()).toEqual(["old1", "old2"]);
    expect(await has("claims/old1")).toBe(true);
  });

  it("the full cleanup run finishes with every task done and writes a jobRuns record", async () => {
    const r = await runJob("cleanupJobs", CLEANUP_TASKS);
    expect(r.errors).toEqual({});
    const run = (await db.doc(`jobRuns/${r.runId}`).get()).data()!;
    expect(run.status).toBe("done");
    expect(Object.keys(run.counts).sort()).toEqual([
      "cancelledDuplicates",
      "draftOrphans",
      "expiredDrafts",
      "expiredRecords",
      "ocrStatEvents",
      "oldMail",
      "retentionCandidates",
    ]);
  });
});

describe("draft cleaning (6.9.8)", () => {
  beforeEach(async () => {
    await resetEmulators();
    await clearStorage();
  });
  afterEach(() => vi.restoreAllMocks());

  it("skips a draft whose lock expired less than LOCK_MARGIN_MS ago, without switching it to cleaning", async () => {
    const now = Date.now();
    await seedDraft("dm", { expiresAt: Timestamp.fromMillis(now - DAY), lock: { lockId: "l_m", expiresAt: Timestamp.fromMillis(now - LOCK_MARGIN_MS + 60_000) } });
    await put("uploads/anon-1/dm/s1");
    const r = await cleanupExpiredDrafts({ nowMs: now, today: "x" });
    expect(r).toMatchObject({ expired: 1, skippedLocked: 1, deleted: 0, uploadsDeleted: 0 });
    expect((await db.doc("drafts/dm").get()).data()!.status).toBe("open");
    expect(await exists("uploads/anon-1/dm/s1")).toBe(true);
    // Past the margin: cleaned.
    const later = await cleanupExpiredDrafts({ nowMs: now + 2 * 60_000, today: "x" });
    expect(later).toMatchObject({ deleted: 1, uploadsDeleted: 1 });
  });

  it("switches to cleaning, deletes uploads, every subcollection (nested too), then the parent last", async () => {
    const now = Date.now();
    await seedDraft("dc", { expiresAt: Timestamp.fromMillis(now - 1000), status: "submitted" });
    await db.doc("drafts/dc/ocr/run1").set({ status: "done" });
    await db.doc("drafts/dc/ocr/_consent").set({ on: true });
    await db.doc("drafts/dc/ocr/run1/retries/r1").set({ at: 1 });
    await put("uploads/anon-1/dc/s1");
    await db.doc("claims/c1/files/f2").set({ fileId: "f2", path: "claims/c1/files/f2/l_commit", generation: "1" });
    await put("claims/c1/files/f2/l_commit");

    // Observe the order: when subcollections are listed the draft is already "cleaning" and uploads are gone.
    const real = DocumentReference.prototype.listCollections;
    const seen: { status?: string; upload?: boolean }[] = [];
    vi.spyOn(DocumentReference.prototype, "listCollections").mockImplementation(async function (this: DocumentReference) {
      if (this.path === "drafts/dc") seen.push({ status: (await this.get()).get("status"), upload: await exists("uploads/anon-1/dc/s1") });
      return real.call(this);
    });

    const r = await cleanupExpiredDrafts({ nowMs: now, today: "x" });
    expect(r).toMatchObject({ deleted: 1, uploadsDeleted: 1, slotsDeleted: 1, subDocsDeleted: 3, failed: 0 });
    expect(seen[0]).toEqual({ status: "cleaning", upload: false });
    for (const p of ["drafts/dc", "drafts/dc/slots/s1", "drafts/dc/ocr/run1", "drafts/dc/ocr/_consent", "drafts/dc/ocr/run1/retries/r1"]) {
      expect(await has(p)).toBe(false);
    }
    expect(await exists("claims/c1/files/f2/l_commit")).toBe(true); // committed claim file kept
  });

  it("an upload that lands while cleaning (started before it) is caught by the final re-list", async () => {
    const now = Date.now();
    await seedDraft("dl", { expiresAt: Timestamp.fromMillis(now - 1000) });
    const real = DocumentReference.prototype.listCollections;
    vi.spyOn(DocumentReference.prototype, "listCollections").mockImplementation(async function (this: DocumentReference) {
      if (this.path === "drafts/dl") await put("uploads/anon-1/dl/late");
      return real.call(this);
    });
    const r = await cleanupExpiredDrafts({ nowMs: now, today: "x" });
    expect(r).toMatchObject({ deleted: 1, uploadsDeleted: 1, failed: 0 });
    expect(await exists("uploads/anon-1/dl/late")).toBe(false);
  });

  it("resumes a draft left in cleaning by an interrupted run, with the same protections", async () => {
    const now = Date.now();
    await seedDraft("dr", { expiresAt: Timestamp.fromMillis(now - 1000), status: "cleaning" });
    await put("uploads/anon-1/dr/s1");
    await put("claims/c1/files/f9/l_stray");
    await db.doc("claims/c1/files/f2").set({ fileId: "f2", path: "claims/c1/files/f2/l_commit", generation: "1" });
    await put("claims/c1/files/f2/l_commit");
    // A live draft of the same claim holding a lock: its copy stays.
    await seedDraft("dlive", { expiresAt: Timestamp.fromMillis(now + DAY), lock: { lockId: "l_live", expiresAt: Timestamp.fromMillis(now + 600_000) } });
    await put("claims/c1/files/f3/l_live");
    const r = await cleanupExpiredDrafts({ nowMs: now, today: "x" });
    expect(r).toMatchObject({ deleted: 1, uploadsDeleted: 1, slotsDeleted: 1, strayCopiesDeleted: 1 });
    expect(await has("drafts/dr")).toBe(false);
    expect(await exists("claims/c1/files/f2/l_commit")).toBe(true);
    expect(await exists("claims/c1/files/f3/l_live")).toBe(true);
    expect(await exists("claims/c1/files/f9/l_stray")).toBe(false);
  });

  it("a failure mid-way leaves the draft in cleaning; the next run finishes it", async () => {
    const now = Date.now();
    await seedDraft("df", { expiresAt: Timestamp.fromMillis(now - 1000) });
    await put("uploads/anon-1/df/s1");
    const spy = vi.spyOn(DocumentReference.prototype, "listCollections").mockRejectedValueOnce(Object.assign(new Error("unavailable"), { code: 14 }));
    await expect(cleanupExpiredDrafts({ nowMs: now, today: "x" })).rejects.toThrow(/could not be cleaned/);
    expect((await db.doc("drafts/df").get()).data()!.status).toBe("cleaning");
    spy.mockRestore();
    const r = await cleanupExpiredDrafts({ nowMs: now, today: "x" });
    expect(r).toMatchObject({ deleted: 1, slotsDeleted: 1 });
    expect(await has("drafts/df/slots/s1")).toBe(false);
  });

  it("monthly sweep deletes slots/ocr docs whose parent draft is gone, once per month", async () => {
    await db.doc("drafts/alive").set({ status: "open", uid: "a" });
    await db.doc("drafts/alive/slots/s1").set({ x: 1 });
    await db.doc("drafts/alive/ocr/k1").set({ x: 1 });
    await db.doc("drafts/gone/slots/s1").set({ x: 1 });
    await db.doc("drafts/gone/ocr/k1").set({ x: 1 });
    await db.doc("drafts/gone/ocr/k1/retries/r1").set({ x: 1 });
    await db.doc("elsewhere/p/slots/s1").set({ x: 1 }); // not under drafts: untouched
    const r = await cleanupDraftOrphansMonthly(ctxAt());
    expect(r).toMatchObject({ skipped: false, slots: 1, ocr: 1 });
    expect(await has("drafts/gone/slots/s1")).toBe(false);
    expect(await has("drafts/gone/ocr/k1")).toBe(false);
    expect(await has("drafts/gone/ocr/k1/retries/r1")).toBe(false);
    expect(await has("drafts/alive/slots/s1")).toBe(true);
    expect(await has("drafts/alive/ocr/k1")).toBe(true);
    expect(await has("elsewhere/p/slots/s1")).toBe(true);
    await db.doc("drafts/gone2/slots/s1").set({ x: 1 });
    expect(await cleanupDraftOrphansMonthly(ctxAt())).toMatchObject({ skipped: true });
    expect(await has("drafts/gone2/slots/s1")).toBe(true);
    expect(await cleanupDraftOrphansMonthly(ctxAt(NOW + 31 * DAY))).toMatchObject({ skipped: false, slots: 1 });
  });
});
