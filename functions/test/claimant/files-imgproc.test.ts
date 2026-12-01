// Design 6.11 영수증 이미지 처리 (14장 "이미지 처리·스캔"): greyscale 8-bit without thresholding, size caps
// (short 1100 / long 4000, never upscale), EXIF rotated and stripped, JPEG q70 progressive, [컬러로 보관] colour
// path, processing version/mode recorded, originalSha256 = upload bytes, dh1/dh2 computed from the upload,
// stored object metadata carries them; form schema still accepts colorKeep (older screens) but normalisation drops
// it (1.14 Q46: no colour archive; the claim pipeline always processes greyscale).
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { checkFileBytes, storeCopy, storedObjectMetadata } from "../../src/claimant/files";
import { claimFormSchema, fileRefSchema, validateForm, type ClaimFormInput } from "../../src/claimant/form";
import { sha256Hex } from "../../src/lib/links";
import { bucket } from "../../src/lib/firebase";
import { IMGPROC, capSize, dh1InputFromUpload, dh2InputFromUpload } from "../../src/duplicates/imgproc";
import { dHash, dHashRaw } from "../../src/duplicates/fingerprint";
import { hamming, FP_MAX_DISTANCE } from "../../src/duplicates/keys";

/** Receipt-like synthetic photo: light paper with dark "text" rows, a red stamp, a soft shadow gradient. */
async function receiptPhoto(width: number, height: number, opts: { orientation?: number; seed?: number; quality?: number } = {}) {
  const seed = opts.seed ?? 1;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    const row = Math.floor(y / Math.max(4, Math.round(height / 60)));
    const textRow = row % 2 === 1;
    for (let x = 0; x < width; x++) {
      const shadow = Math.round((x / width) * 50); // left-to-right shadow
      let v = 225 - shadow;
      const col = Math.floor(x / Math.max(3, Math.round(width / 80)));
      if (textRow && (col * 31 + row * 17 + seed * 7) % 5 < 2) v = 60 - Math.round(shadow / 3);
      const i = (y * width + x) * 3;
      const stamp = x > width * 0.6 && x < width * 0.8 && y > height * 0.7 && y < height * 0.8;
      raw[i] = stamp ? 200 : v;
      raw[i + 1] = stamp ? 40 : v;
      raw[i + 2] = stamp ? 40 : v;
    }
  }
  let s = sharp(raw, { raw: { width, height, channels: 3 } });
  if (opts.orientation) s = s.withMetadata({ orientation: opts.orientation });
  return s.jpeg({ quality: opts.quality ?? 90 }).toBuffer();
}

describe("capSize", () => {
  it("caps short side 1100 and long side 4000, keeps aspect, never upscales", () => {
    expect(capSize(1600, 2400)).toEqual({ width: 1100, height: 1650 });
    expect(capSize(1000, 8000)).toEqual({ width: 500, height: 4000 }); // long receipt: long-side cap wins
    expect(capSize(4800, 1600)).toEqual({ width: 3300, height: 1100 });
    expect(capSize(900, 1200)).toBeNull();
    expect(capSize(1100, 4000)).toBeNull();
  });
});

describe("checkFileBytes (6.11 처리)", () => {
  it("greyscale path: 1 channel 8-bit JPEG, capped, EXIF applied and stripped, progressive, version/mode recorded", async () => {
    // 1600x2400 stored with EXIF orientation 6 (rotate 90° clockwise) -> displayed 2400x1600.
    const up = await receiptPhoto(1600, 2400, { orientation: 6 });
    expect((await sharp(up).metadata()).orientation).toBe(6);
    const c = await checkFileBytes(up, "s_test0001");
    expect(c.contentType).toBe("image/jpeg");
    expect(c.imgprocVersion).toBe("imgproc-v1");
    expect(c.imgprocMode).toBe("gray");
    expect(c.originalSha256).toBe(sha256Hex(up));
    expect(c.storedSha256).toBe(sha256Hex(c.bytes));
    const m = await sharp(c.bytes).metadata();
    expect(m.format).toBe("jpeg");
    expect(m.channels).toBe(1);
    expect(m.space).toBe("b-w");
    expect(m.depth).toBe("uchar");
    expect(m.isProgressive).toBe(true);
    expect(m.orientation).toBeUndefined();
    expect(m.exif).toBeUndefined();
    expect(m.icc).toBeUndefined();
    // rotated: landscape, short side capped at 1100
    expect([m.width, m.height]).toEqual([1650, 1100]);
    // Not thresholded: many distinct grey levels remain.
    const { data } = await sharp(c.bytes).raw().toBuffer({ resolveWithObject: true });
    expect(new Set(data).size).toBeGreaterThan(32);
    // (Storage size vs the colour path is measured with pilot samples, Q39; synthetic patterns are not representative.)
  });

  it("contrast stretch: a washed-out photo uses (almost) the full grey range after processing", async () => {
    const flat = await sharp(await receiptPhoto(600, 900))
      .linear(0.3, 140) // compress to a faint 140..215 range (faded thermal paper)
      .jpeg({ quality: 92 })
      .toBuffer();
    const before = await sharp(flat).greyscale().stats();
    const c = await checkFileBytes(flat, "s_test0002");
    const after = await sharp(c.bytes).stats();
    const range = (s: sharp.Stats) => s.channels[0].max - s.channels[0].min;
    expect(range(after)).toBeGreaterThan(range(before) + 60);
  });

  it("never upscales small photos; long receipts hit the 4000 long-side cap", async () => {
    const small = await checkFileBytes(await receiptPhoto(500, 700), "s_test0003");
    const sm = await sharp(small.bytes).metadata();
    expect([sm.width, sm.height]).toEqual([500, 700]);
    const long = await checkFileBytes(await receiptPhoto(1000, 4800), "s_test0004");
    const lm = await sharp(long.bytes).metadata();
    expect(lm.height).toBe(4000);
    expect(lm.width).toBe(833);
    expect(Math.min(lm.width!, lm.height!)).toBeLessThanOrEqual(IMGPROC.shortSideMax);
    // Oversized upload (bypassing the client caps): bounded working size, same final caps.
    const big = await sharp({ create: { width: 3000, height: 7000, channels: 3, background: { r: 230, g: 225, b: 220 } } })
      .composite([{ input: await receiptPhoto(600, 900), left: 100, top: 100 }])
      .jpeg({ quality: 80 })
      .toBuffer();
    const bm = await sharp((await checkFileBytes(big, "s_test0013")).bytes).metadata();
    expect([bm.width, bm.height]).toEqual([1100, 2567]);
  });

  it("[컬러로 보관]: colour JPEG (3 channels), same caps, mode color, EXIF stripped", async () => {
    const up = await receiptPhoto(1600, 2400, { orientation: 6 });
    const c = await checkFileBytes(up, "s_test0005", { colorKeep: true });
    expect(c.imgprocMode).toBe("color");
    expect(c.imgprocVersion).toBe("imgproc-v1");
    const m = await sharp(c.bytes).metadata();
    expect(m.channels).toBe(3);
    expect(m.space).toBe("srgb");
    expect([m.width, m.height]).toEqual([1650, 1100]);
    expect(m.exif).toBeUndefined();
    // the red stamp is still red
    const st = await sharp(c.bytes).stats();
    expect(st.channels[0].max - st.channels[1].min).toBeGreaterThan(100);
    // fingerprints are mode-independent (computed from the upload bytes)
    const g = await checkFileBytes(up, "s_test0006");
    expect(c.uploadFingerprints).toEqual(g.uploadFingerprints);
  });

  it("upload fingerprints: dh2 = steps 2-4 of the upload, dh1 = reproduced old path", async () => {
    const up = await receiptPhoto(1500, 2600, { seed: 3 });
    const c = await checkFileBytes(up, "s_test0007");
    expect(c.uploadFingerprints!.dh1).toMatch(/^[0-9a-f]{16}$/);
    expect(c.uploadFingerprints!.dh2).toBe(await dHashRaw(await dh2InputFromUpload(up)));
    expect(c.uploadFingerprints!.dh1).toBe(await dHash(await dh1InputFromUpload(up)));
  });

  it("dh1 reproduction stays within the Q32 threshold of the old browser+server path (synthetic sample)", async () => {
    // "Camera" original -> old path: browser long side 2000 q0.8, server rotate q85 (archive) -> dh1 of archive.
    const camera = await receiptPhoto(2400, 3600, { seed: 5, quality: 95 });
    const oldBrowser = await sharp(camera).resize({ width: 2000, height: 2000, fit: "inside" }).jpeg({ quality: 80 }).toBuffer();
    const oldArchive = await sharp(oldBrowser).rotate().jpeg({ quality: 85 }).toBuffer();
    const oldDh1 = await dHash(oldArchive);
    // New path: browser short 1600 / long 4800 q0.9 upload -> server reproduction.
    const newUpload = await sharp(camera).resize({ width: 1600, height: 4800, fit: "inside" }).jpeg({ quality: 90 }).toBuffer();
    const c = await checkFileBytes(newUpload, "s_test0008");
    expect(hamming(oldDh1, c.uploadFingerprints!.dh1!)).toBeLessThanOrEqual(Math.min(3, FP_MAX_DISTANCE));
  });

  it("flat (single-colour) and tiny photos are processed without errors", async () => {
    for (const [w, h] of [[120, 90], [8, 8]]) {
      const flat = await sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 120, b: 40 } } }).jpeg().toBuffer();
      const c = await checkFileBytes(flat, "s_test0014");
      const m = await sharp(c.bytes).metadata();
      expect([m.width, m.height, m.channels]).toEqual([w, h, 1]);
      expect(c.uploadFingerprints!.dh2).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  it("PDF stays PDF (no processing, no version)", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage([300, 400]).drawText("receipt");
    const buf = Buffer.from(await pdf.save());
    const c = await checkFileBytes(buf, "s_test0009", { colorKeep: true });
    expect(c.contentType).toBe("application/pdf");
    expect(c.bytes.equals(buf)).toBe(true);
    expect(c.imgprocVersion).toBeNull();
    expect(c.imgprocMode).toBeNull();
    expect(c.uploadFingerprints).toBeNull();
  });

  it("decode limits still apply (too large, unreadable)", async () => {
    const huge = await sharp({ create: { width: 8100, height: 10, channels: 3, background: "#fff" } }).jpeg().toBuffer();
    await expect(checkFileBytes(huge, "s_test0010")).rejects.toMatchObject({ details: { reason: "image_too_large" } });
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(50, 1)]);
    await expect(checkFileBytes(broken, "s_test0011")).rejects.toMatchObject({ details: { reason: "image_unreadable" } });
  });
});

describe("storeCopy metadata", () => {
  it("records imgproc version/mode and upload fingerprints on the stored object", async () => {
    const c = await checkFileBytes(await receiptPhoto(800, 1200), "s_test0012");
    const meta = storedObjectMetadata("lock-1", c);
    expect(meta).toMatchObject({ lockId: "lock-1", imgprocVersion: "imgproc-v1", imgprocMode: "gray", fpSource: "upload" });
    expect(meta.fpDh1).toBe(c.uploadFingerprints!.dh1);
    expect(meta.fpDh2).toBe(c.uploadFingerprints!.dh2);
    const id = `c${Date.now()}`;
    const copy = await storeCopy({ claimId: id, fileId: "f_abcdefgh01", lockId: "lock-1", fileName: "receipt-1-1.jpg", checked: c });
    const [m] = await bucket().file(copy.path).getMetadata();
    expect(m.contentType).toBe("image/jpeg");
    expect(m.metadata).toMatchObject({ imgprocVersion: "imgproc-v1", imgprocMode: "gray", fpDh1: c.uploadFingerprints!.dh1 });
  });
});

describe("form schema colorKeep (removed option, 1.14 Q46)", () => {
  it("still accepts colorKeep on a new slot (backward compatible) but the normalised form drops it", () => {
    expect(fileRefSchema.parse({ slotId: "s_abcdefgh", colorKeep: true })).toEqual({ slotId: "s_abcdefgh", colorKeep: true });
    expect(() => fileRefSchema.parse({ slotId: "s_abcdefgh", colorKeep: "yes" })).toThrow();
    expect(claimFormSchema.shape.receipts.element.shape.files.element).toBe(fileRefSchema);
    const input = (files: ClaimFormInput["receipts"][number]["files"]): ClaimFormInput => ({
      committeeCode: "10",
      departmentCode: "10.1",
      receipts: [
        {
          receiptId: "r1",
          receiptDate: "2026-11-15",
          merchant: "Costco",
          noMerchant: false,
          receiptAmount: "12.00",
          files,
          allocations: [{ itemCode: "10.102", description: "다과", amount: "12.00" }],
          partialReason: null,
          exceptionReason: null,
        },
      ],
      claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", phone: "408-555-1234", delivery: "pickup", address: null },
      payee: null,
    });
    const withFlag = validateForm(claimFormSchema.parse(input([{ slotId: "s_abcdefgh", colorKeep: true }, { fileId: "f_abcdefgh" }])), "2026-11-30");
    const without = validateForm(claimFormSchema.parse(input([{ slotId: "s_abcdefgh" }, { fileId: "f_abcdefgh" }])), "2026-11-30");
    expect(withFlag.receipts[0].files).toEqual([{ slotId: "s_abcdefgh" }, { fileId: "f_abcdefgh" }]);
    // Same normalised form -> same submission key whether or not an older screen sent the flag.
    expect(withFlag).toEqual(without);
  });
});
