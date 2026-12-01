// Design 6.8 참고 후보 계산 작업: thumbnails + 64-bit fingerprints per page, 4-chunk index members keyed by
// claim/file/page/generation (idempotent), active-only search with full-distance re-check, read budget
// => partial, PDF pages, released members excluded, 3 attempts then failed.
import { beforeEach, describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import { duplicatesHandlers as H } from "../../src/duplicates/handlers";
import { dHash } from "../../src/duplicates/fingerprint";
import { fpChunks, hamming, FP_ALGO, FP_MAX_DISTANCE } from "../../src/duplicates/keys";
import { processScanJob, runDuplicateScan, syncFingerprintMembers } from "../../src/duplicates/scan";
import { enqueueDuplicateScan } from "../../src/duplicates/reserve";
import { makeImage, seedClaim, upload, type R } from "./fixtures";

async function claimWithImages(claimId: string, receipts: { id: string; files: { fileId: string; buf: Buffer; contentType?: string }[] }[], round = 1) {
  const rs: R[] = [];
  let i = 0;
  for (const r of receipts) {
    const files = [];
    for (const f of r.files) {
      const up = await upload(`claims/${claimId}/files/${f.fileId}/lock1`, f.buf, f.contentType ?? "image/jpeg");
      files.push({ fileId: f.fileId, path: up.path, generation: up.generation, contentType: f.contentType ?? "image/jpeg" });
    }
    rs.push({ receiptId: r.id, date: `2026-03-${10 + i++}`, amount: 1000 + i, merchant: `m${claimId}${i}`, files });
  }
  await seedClaim(claimId, rs, { round, scan: { round, status: "pending", at: Timestamp.now() } });
}

const fpMembersOf = async (claimId: string) =>
  (await db.collectionGroup("members").where("kind", "==", "fp").where("claimId", "==", claimId).get()).docs.map((d) => ({ path: d.ref.path, ...(d.data() as any) }));

describe("fingerprints", () => {
  it("dHash is stable under recompression/resizing and differs for other images", async () => {
    const a = await dHash(await makeImage(1));
    const b = await dHash(await makeImage(1, { width: 300, height: 450, quality: 50 }));
    const c = await dHash(await makeImage(2));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(hamming(a, b)).toBeLessThanOrEqual(FP_MAX_DISTANCE);
    expect(hamming(a, c)).toBeGreaterThan(FP_MAX_DISTANCE);
  });
});

describe("runDuplicateScan", () => {
  beforeEach(resetEmulators);

  it("indexes pages, finds a re-taken photo in another claim, records reverse link, is idempotent", async () => {
    await claimWithImages("A", [{ id: "r1", files: [{ fileId: "fa", buf: await makeImage(1) }] }]);
    expect(await runDuplicateScan("A", 1)).toEqual({ skipped: false, status: "done" });
    const fa = (await db.doc("claims/A/files/fa").get()).data()!;
    expect(fa.fingerprints).toHaveLength(1);
    expect(fa.thumbnailPath).toBe("thumbnails/A/fa/1.jpg");
    expect(fa.fingerprintGeneration).toBeTruthy();
    const [exists] = await bucket().file("thumbnails/A/fa/1.jpg").exists();
    expect(exists).toBe(true);
    const am = await fpMembersOf("A");
    // Two fingerprint versions in parallel (6.11): 4 chunk members each.
    expect(am).toHaveLength(8);
    const dh2 = fa.fingerprintSets.dh2.fps[0];
    expect(fa.fingerprintSets.dh1).toEqual({ fps: fa.fingerprints, source: "resaved" });
    expect(dh2).toMatch(/^[0-9a-f]{16}$/);
    expect(am.map((m) => m.path.split("/")[1]).sort()).toEqual(
      [...fpChunks(fa.fingerprints[0]).map((c, i) => `${FP_ALGO}_${i}_${c}`), ...fpChunks(dh2).map((c, i) => `dh2_${i}_${c}`)].sort(),
    );
    expect(am.every((m) => m.path.endsWith(`/A_fa_1_${fa.generation}`))).toBe(true);
    expect(am.filter((m) => m.version === "dh2").every((m) => m.source === "resaved" && m.fingerprint === dh2)).toBe(true);
    expect((await db.doc("claims/A").get()).data()!.duplicateScan.status).toBe("done");

    await claimWithImages("B", [
      { id: "r1", files: [{ fileId: "fb", buf: await makeImage(1, { width: 360, height: 540, quality: 60 }) }] },
      { id: "r2", files: [{ fileId: "fc", buf: await makeImage(7) }] },
    ]);
    await runDuplicateScan("B", 1);
    const rev = (await db.doc("claims/B/finance/duplicateReview").get()).data()!;
    const image = rev.rounds["1"].image;
    expect(image.r1.map((c: any) => [c.claimId, c.fileId, c.ownFileId])).toEqual([["A", "fa", "fb"]]);
    expect(image.r2).toBeUndefined();
    const aRev = (await db.doc("claims/A/finance/duplicateReview").get()).data()!;
    expect(Object.values(aRev.reverse).map((c: any) => [c.claimId, c.fileId, c.ownFileId])).toEqual([["B", "fb", "fa"]]);

    await runDuplicateScan("B", 1);
    expect(await fpMembersOf("B")).toHaveLength(16);

    // A cancelled -> its members are released and no longer found
    await db.doc("claims/A").update({ status: "cancelled" });
    await syncFingerprintMembers("A");
    expect((await fpMembersOf("A")).every((m) => m.status === "released")).toBe(true);
    await runDuplicateScan("B", 1);
    const after = (await db.doc("claims/B/finance/duplicateReview").get()).data()!;
    expect(after.rounds["1"].image.r1).toBeUndefined();
    // stale round is skipped
    expect(await runDuplicateScan("B", 2)).toEqual({ skipped: true });
  });

  it("finance overview shows image candidates both ways with private thumbnails", async () => {
    const fin = staffToken(await seedActiveAccount("finance", "finance", null));
    await claimWithImages("A", [{ id: "r1", files: [{ fileId: "fa", buf: await makeImage(11) }] }]);
    await runDuplicateScan("A", 1);
    await claimWithImages("B", [{ id: "r1", files: [{ fileId: "fb", buf: await makeImage(11, { quality: 40 }) }] }]);
    await runDuplicateScan("B", 1);
    const b: any = await H.getDuplicateCandidates(fakeRequest({ claimId: "B" }, fin));
    expect(b.scan.status).toBe("done");
    expect(b.receipts[0].imageCandidates).toEqual([expect.objectContaining({ claimId: "A", receiptId: "r1", ownFileId: "fb" })]);
    expect(b.receipts[0].imageCandidates[0].thumb).toContain(encodeURIComponent("thumbnails/A/fa/1.jpg"));
    expect(b.receipts[0].files[0].thumbs[0]).toContain(encodeURIComponent("thumbnails/B/fb/1.jpg"));
    const a: any = await H.getDuplicateCandidates(fakeRequest({ claimId: "A" }, fin));
    expect(a.receipts[0].imageCandidates.map((c: any) => c.claimId)).toEqual(["B"]);
  });

  it("files dropped on resubmit are released; PDF pages with an embedded JPEG are fingerprinted, others make it partial", async () => {
    const pdf = await PDFDocument.create();
    const jpg = await pdf.embedJpg(await makeImage(3));
    pdf.addPage([400, 600]).drawImage(jpg, { x: 0, y: 0, width: 400, height: 600 });
    pdf.addPage([400, 600]).drawText("no image here");
    const pdfBuf = Buffer.from(await pdf.save());
    await claimWithImages("P", [
      { id: "r1", files: [{ fileId: "fp", buf: pdfBuf, contentType: "application/pdf" }] },
      { id: "r2", files: [{ fileId: "fx", buf: await makeImage(4) }] },
    ]);
    expect(await runDuplicateScan("P", 1)).toEqual({ skipped: false, status: "partial" });
    const f = (await db.doc("claims/P/files/fp").get()).data()!;
    expect(f.fingerprints[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(f.fingerprints[1]).toBe("");
    const rev = (await db.doc("claims/P/finance/duplicateReview").get()).data()!;
    expect(rev.scan).toMatchObject({ status: "partial", pagesTotal: 3, pagesFingerprinted: 2 });
    expect((await db.doc("claims/P").get()).data()!.duplicateScan.status).toBe("partial");

    // round 2 drops r2 (file fx): its members become released
    const claim = (await db.doc("claims/P").get()).data()!;
    await db.doc("claims/P").update({ round: 2, entries: [claim.entries[0]] });
    await runDuplicateScan("P", 2);
    const ms = await fpMembersOf("P");
    expect(ms.filter((m) => m.fileId === "fx").every((m) => m.status === "released")).toBe(true);
    expect(ms.filter((m) => m.fileId === "fp").every((m) => m.status === "active" && m.round === 2)).toBe(true);
  });

  it("read budget: a chunk with more than 2,000 active members makes the result partial", async () => {
    const buf = await makeImage(5);
    const fp = await dHash(buf);
    const chunk0 = fpChunks(fp)[0];
    for (let b = 0; b < 5; b++) {
      const batch = db.batch();
      for (let i = 0; i < 401; i++) {
        const n = b * 401 + i;
        batch.set(db.doc(`receiptFingerprints/${FP_ALGO}_0_${chunk0}/members/X${n}_f_1_1`), {
          kind: "fp", claimId: `X${n}`, receiptId: "r1", fileId: "f", page: 1, generation: "1", round: 1,
          fingerprint: "ffffffffffffffff", status: "active", updatedAt: Timestamp.now(),
        });
      }
      await batch.commit();
    }
    await claimWithImages("C", [{ id: "r1", files: [{ fileId: "fc", buf }] }]);
    expect(await runDuplicateScan("C", 1)).toEqual({ skipped: false, status: "partial" });
    const rev = (await db.doc("claims/C/finance/duplicateReview").get()).data()!;
    expect(rev.scan.chunksTruncated).toBe(1);
  });

  it("job is idempotent by claim+round and marks the round failed after 3 attempts", async () => {
    await seedClaimMissingFile();
    await enqueueDuplicateScan("D", 1);
    await enqueueDuplicateScan("D", 1);
    expect((await db.collection("scanJobs").get()).size).toBe(1);
    for (let i = 0; i < 2; i++) await expect(processScanJob("D_1")).rejects.toThrow();
    await processScanJob("D_1"); // third attempt: no throw, marked failed
    expect((await db.doc("claims/D").get()).data()!.duplicateScan.status).toBe("failed");
    expect((await db.doc("scanJobs/D_1").get()).data()!).toMatchObject({ status: "failed", attempts: 3 });
    await processScanJob("D_1"); // terminal: ignored
    expect((await db.doc("scanJobs/D_1").get()).data()!.attempts).toBe(3);
  });
});

async function seedClaimMissingFile() {
  await seedClaim("D", [{ receiptId: "r1", date: "2026-01-01", amount: 1, merchant: "x", files: [{ fileId: "gone", path: "claims/D/files/gone/x", generation: "1" }] }], {
    scan: { round: 1, status: "pending", at: Timestamp.now() },
  });
}
