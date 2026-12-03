// Design 6.11 지문 버전 이관 (dh1 -> dh2) + 6.8 참고 후보 계산: both versions computed and indexed for new files
// (source "upload" from the submit-time values on the stored object), search in both with per-version read
// budgets and merged candidates, cancel/restore reflected in both, backfill of legacy files (source "resaved"),
// reconciliation of (file, page, generation, status) sets, partial results before reconciliation, settings.
import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { resetEmulators } from "../helpers";
import { checkFileBytes, storedObjectMetadata } from "../../src/claimant/files";
import { fpChunks } from "../../src/duplicates/keys";
import { runDuplicateScan, syncFingerprintMembers } from "../../src/duplicates/scan";
import * as fingerprint from "../../src/duplicates/fingerprint";
import { fpMemberRefsOfFile, parseFpSettings, FP_SETTINGS_DEFAULTS } from "../../src/duplicates/fpVersions";
import { backfillFingerprintVersion, reconcileFingerprintVersions } from "../../src/duplicates/fpMigrate";
import { makeImage, seedClaim, upload, type R } from "./fixtures";

const fpMembersOf = async (claimId: string) =>
  (await db.collectionGroup("members").where("kind", "==", "fp").where("claimId", "==", claimId).get()).docs.map((d) => ({
    path: d.ref.path,
    ...(d.data() as any),
  }));

/** Old-style archive copy (pre-6.11): what the old browser + server produced; no imgproc metadata. */
async function legacyClaim(claimId: string, seed: number, opts: { status?: any } = {}) {
  const buf = await makeImage(seed);
  const up = await upload(`claims/${claimId}/files/f${claimId}/lock1`, buf);
  const r: R = { receiptId: "r1", date: "2026-03-10", amount: 1000 + seed, merchant: `m${claimId}`, files: [{ fileId: `f${claimId}`, path: up.path, generation: up.generation }] };
  await seedClaim(claimId, [r], { status: opts.status, scan: { round: 1, status: "pending", at: Timestamp.now() } });
}

/** New-style file: processed at submit (checkFileBytes) and stored with its metadata, as storeCopy does. */
async function newClaim(claimId: string, uploadBytes: Buffer, colorKeep = false) {
  const checked = await checkFileBytes(uploadBytes, "s_abcdefgh", { colorKeep });
  const path = `claims/${claimId}/files/f${claimId}/lock1`;
  const f = bucket().file(path);
  await f.save(checked.bytes, { contentType: "image/jpeg", resumable: false, metadata: { metadata: storedObjectMetadata("lock1", checked) } });
  const [meta] = await f.getMetadata();
  const r: R = { receiptId: "r1", date: "2026-03-11", amount: 2000, merchant: `m${claimId}`, files: [{ fileId: `f${claimId}`, path, generation: String(meta.generation) }] };
  await seedClaim(claimId, [r], { scan: { round: 1, status: "pending", at: Timestamp.now() } });
  return checked;
}

/** A larger "camera" picture the way the new client uploads it (colour, q0.9). */
async function cameraUpload(seed: number) {
  return sharp(await makeImage(seed, { width: 1200, height: 1800, quality: 95 })).jpeg({ quality: 90 }).toBuffer();
}

describe("fingerprint settings", () => {
  it("defaults to writing and searching both; invalid combinations fall back to both", () => {
    expect(parseFpSettings(undefined)).toEqual(FP_SETTINGS_DEFAULTS);
    expect(parseFpSettings({ searchVersions: ["dh2"], writeVersions: ["dh1", "dh2"] })).toEqual({ searchVersions: ["dh2"], writeVersions: ["dh1", "dh2"] });
    expect(parseFpSettings({ searchVersions: ["dh2"], writeVersions: ["dh1"] })).toEqual(FP_SETTINGS_DEFAULTS); // search not written
    expect(parseFpSettings({ searchVersions: [], writeVersions: ["dh1"] })).toEqual(FP_SETTINGS_DEFAULTS);
    expect(parseFpSettings({ searchVersions: ["dh9"] })).toEqual(FP_SETTINGS_DEFAULTS);
    expect(parseFpSettings({ searchVersions: ["dh1"] })).toEqual({ searchVersions: ["dh1"], writeVersions: ["dh1", "dh2"] });
  });
});

describe("dh1 + dh2 in parallel", () => {
  beforeEach(resetEmulators);

  it("new file: both versions from the upload (source upload), imgproc recorded, both indexed, cancel/restore in both", async () => {
    const up = await cameraUpload(21);
    const checked = await newClaim("N", up);
    expect(await runDuplicateScan("N", 1)).toEqual({ skipped: false, status: "done" });
    const f = (await db.doc("claims/N/files/fN").get()).data()!;
    expect(f.fingerprintSets.dh1).toEqual({ fps: [checked.uploadFingerprints!.dh1], source: "upload" });
    expect(f.fingerprintSets.dh2).toEqual({ fps: [checked.uploadFingerprints!.dh2], source: "upload" });
    expect(f.fingerprints).toEqual([checked.uploadFingerprints!.dh1]);
    expect(f).toMatchObject({ imgprocVersion: "imgproc-v1", imgprocMode: "gray" });
    // Thumbnail from the stored (greyscale) image, long side 400.
    const [thumb] = await bucket().file("thumbnails/N/fN/1.jpg").download();
    const tm = await sharp(thumb).metadata();
    expect(Math.max(tm.width!, tm.height!)).toBe(400);

    const ms = await fpMembersOf("N");
    expect(ms).toHaveLength(8);
    expect(ms.filter((m) => m.version === "dh2").map((m) => m.path.split("/")[1]).sort()).toEqual(
      fpChunks(checked.uploadFingerprints!.dh2!).map((c, i) => `dh2_${i}_${c}`).sort(),
    );
    expect(ms.every((m) => m.source === "upload" && m.status === "active")).toBe(true);

    await db.doc("claims/N").update({ status: "cancelled" });
    await syncFingerprintMembers("N");
    expect((await fpMembersOf("N")).every((m) => m.status === "released")).toBe(true);
    await db.doc("claims/N").update({ status: "finance_review" });
    await syncFingerprintMembers("N");
    expect((await fpMembersOf("N")).every((m) => m.status === "active")).toBe(true);

    // Cleanup helper covers both versions' member docs.
    const refs = fpMemberRefsOfFile("N", "fN", f as any);
    expect(refs).toHaveLength(8);
    expect(new Set(refs.map((r) => r.path))).toEqual(new Set(ms.map((m) => m.path)));
  });

  it.each(["cancelled", "resubmitted"])("releases stale fingerprint members after the claim is %s mid-scan", async (change) => {
    await legacyClaim("Q67", 53);
    const ref = db.doc("claims/Q67");
    const compute = fingerprint.fingerprintFile;
    const stub = vi.spyOn(fingerprint, "fingerprintFile").mockImplementationOnce(async (...args) => {
      if (change === "cancelled") {
        await ref.update({ status: "cancelled" });
      } else {
        await ref.update({ status: "dept_review", round: 2, entries: [], duplicateScan: { round: 2, status: "pending", at: Timestamp.now() } });
      }
      await syncFingerprintMembers("Q67");
      return compute(...args);
    });
    try {
      await expect(runDuplicateScan("Q67", 1)).resolves.toEqual({ skipped: true });
      const members = await fpMembersOf("Q67");
      expect(members).toHaveLength(8);
      expect(members.every((m) => m.status === "released")).toBe(true);
      if (change === "resubmitted") expect((await ref.get()).get("duplicateScan")).toMatchObject({ round: 2, status: "pending" });
    } finally {
      stub.mockRestore();
    }
  });

  it("colour-kept files fingerprint the same as greyscale ones (input = upload bytes)", async () => {
    const up = await cameraUpload(22);
    const g = await newClaim("G", up);
    const c = await newClaim("C", up, true);
    expect(c.uploadFingerprints).toEqual(g.uploadFingerprints);
    await runDuplicateScan("G", 1);
    await runDuplicateScan("C", 1);
    const rev = (await db.doc("claims/C/finance/duplicateReview").get()).data()!;
    expect(rev.rounds["1"].image.r1).toEqual([expect.objectContaining({ claimId: "G", distance: 0, distances: { dh1: 0, dh2: 0 } })]);
  });

  it("merges candidates of both versions: a legacy claim is found through dh1, a re-taken new one through both", async () => {
    // Legacy claim L stored the old way from the same scene.
    await legacyClaim("L", 31);
    await runDuplicateScan("L", 1);
    // New claim from the same scene, uploaded by the new client.
    await newClaim("M", await cameraUpload(31));
    await runDuplicateScan("M", 1);
    const rev = (await db.doc("claims/M/finance/duplicateReview").get()).data()!;
    const list = rev.rounds["1"].image.r1;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ claimId: "L", fileId: "fL" });
    expect(list[0].distances.dh1).toBeDefined();
    expect(list[0].distance).toBe(Math.min(...(Object.values(list[0].distances) as number[])));
    expect(rev.scan.versions.dh1).toMatchObject({ indexComplete: true, pagesFingerprinted: 1, chunksRead: 4 });
    expect(rev.scan.versions.dh2).toMatchObject({ indexComplete: false, pagesFingerprinted: 1, chunksRead: 4 });
  });

  it("per-version read budget: a crowded dh2 chunk makes the result partial", async () => {
    const checked = await newClaim("B", await cameraUpload(41));
    const chunk0 = fpChunks(checked.uploadFingerprints!.dh2!)[0];
    for (let b = 0; b < 5; b++) {
      const batch = db.batch();
      for (let i = 0; i < 401; i++) {
        const n = b * 401 + i;
        batch.set(db.doc(`receiptFingerprints/dh2_0_${chunk0}/members/X${n}_f_1_1`), {
          kind: "fp", claimId: `X${n}`, receiptId: "r1", fileId: "f", page: 1, generation: "1", round: 1,
          fingerprint: "ffffffffffffffff", status: "active", version: "dh2", source: "upload", updatedAt: Timestamp.now(),
        });
      }
      await batch.commit();
    }
    expect(await runDuplicateScan("B", 1)).toEqual({ skipped: false, status: "partial" });
    const rev = (await db.doc("claims/B/finance/duplicateReview").get()).data()!;
    expect(rev.scan.versions.dh2.chunksTruncated).toBe(1);
    expect(rev.scan.versions.dh1.chunksTruncated).toBe(0);
  });

  it("dh2-only search is partial until reconciliation matched; settings are never flipped by the jobs", async () => {
    await db.doc("settings/fingerprints").set({ searchVersions: ["dh2"], writeVersions: ["dh1", "dh2"] });
    await newClaim("S", await cameraUpload(51));
    expect(await runDuplicateScan("S", 1)).toEqual({ skipped: false, status: "partial" });
    const r = await reconcileFingerprintVersions();
    expect(r.match).toBe(true);
    expect((await db.doc("fingerprintMigration/dh2").get()).data()!.reconcile.match).toBe(true);
    expect(await runDuplicateScan("S", 1)).toEqual({ skipped: false, status: "done" });
    expect((await db.doc("settings/fingerprints").get()).data()).toEqual({ searchVersions: ["dh2"], writeVersions: ["dh1", "dh2"] });
  });
});

describe("backfill and reconciliation", () => {
  beforeEach(resetEmulators);

  it("builds dh2 for legacy files from the stored copy (resaved), keeps status, is idempotent, reconciles", async () => {
    // Legacy state: only dh1 was written.
    await db.doc("settings/fingerprints").set({ searchVersions: ["dh1"], writeVersions: ["dh1"] });
    await legacyClaim("A", 61);
    await legacyClaim("X", 62);
    await runDuplicateScan("A", 1);
    await runDuplicateScan("X", 1);
    await db.doc("claims/X").update({ status: "cancelled" });
    await syncFingerprintMembers("X");
    expect((await fpMembersOf("A")).map((m) => m.version)).toEqual(["dh1", "dh1", "dh1", "dh1"]);
    // Before backfill: dh2 has no members -> reconciliation does not match.
    await db.doc("settings/fingerprints").set({ searchVersions: ["dh1", "dh2"], writeVersions: ["dh1", "dh2"] });
    expect((await reconcileFingerprintVersions()).match).toBe(false);

    const r1 = await backfillFingerprintVersion();
    expect(r1).toMatchObject({ target: "dh2", filesDone: 2, filesSkipped: 0, failed: [] });
    const a = (await db.doc("claims/A/files/fA").get()).data()!;
    expect(a.fingerprintSets.dh2.source).toBe("resaved");
    expect(a.fingerprintSets.dh1.source).toBe("resaved");
    expect(a.imgprocVersion).toBeNull();
    const am = await fpMembersOf("A");
    expect(am.filter((m) => m.version === "dh2" && m.status === "active" && m.source === "resaved")).toHaveLength(4);
    const xm = await fpMembersOf("X");
    expect(xm.filter((m) => m.version === "dh2")).toHaveLength(4);
    expect(xm.every((m) => m.status === "released")).toBe(true);

    const r2 = await backfillFingerprintVersion();
    expect(r2).toMatchObject({ filesDone: 0, filesSkipped: 2 });
    expect((await db.doc("fingerprintMigration/dh2").get()).data()!.backfill).toMatchObject({ filesDone: 0, filesSkipped: 2, failedCount: 0 });

    const rec = await reconcileFingerprintVersions();
    expect(rec).toMatchObject({ match: true, files: 2, elements: { dh1: 2, dh2: 2 }, mismatchCount: 0 });

    // A missing dh2 member (or a status that differs) is a mismatch; repair + repeat makes it match again.
    const dh2 = a.fingerprintSets.dh2.fps[0];
    await db.doc(`receiptFingerprints/dh2_2_${fpChunks(dh2)[2]}/members/A_fA_1_${a.generation}`).delete();
    await db.doc(`receiptFingerprints/dh1_0_${fpChunks(a.fingerprints[0])[0]}/members/A_fA_1_${a.generation}`).update({ status: "released" });
    const bad = await reconcileFingerprintVersions({ repair: true });
    expect(bad.match).toBe(false);
    expect(bad.repairedClaims).toBe(1);
    expect(bad.mismatches.join("\n")).toContain("A: only dh1");
    expect((await reconcileFingerprintVersions()).match).toBe(true);
  });

  it("while backfilling, new submissions write both versions and cancel releases both", async () => {
    await db.doc("settings/fingerprints").set({ searchVersions: ["dh1"], writeVersions: ["dh1"] });
    await legacyClaim("A", 71);
    await runDuplicateScan("A", 1);
    await db.doc("settings/fingerprints").delete(); // back to defaults: write both
    await newClaim("N", await cameraUpload(72));
    await runDuplicateScan("N", 1);
    expect(new Set((await fpMembersOf("N")).map((m) => m.version))).toEqual(new Set(["dh1", "dh2"]));
    await backfillFingerprintVersion({ maxClaims: 1 }); // first claim only (A)
    await db.doc("claims/N").update({ status: "cancelled" });
    await syncFingerprintMembers("N");
    expect((await fpMembersOf("N")).every((m) => m.status === "released")).toBe(true);
    const rec = await reconcileFingerprintVersions();
    expect(rec.match).toBe(true);
  });
});
