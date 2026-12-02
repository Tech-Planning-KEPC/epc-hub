// Pass-through JPEG check (design 6.9.3 step 5, 8.3.0 I2): the original bytes go to the model only when the whole
// file, SOI to EOI, is a standard JPEG without metadata and without anything after EOI. Adversarial inputs.
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { checkJpegStructure, passThrough, prepareOne } from "../../src/ocr/prep";

const img = (w = 120, h = 160, opts: sharp.JpegOptions = {}) =>
  sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 120, b: 40 } } })
    .composite([{ input: { create: { width: Math.floor(w / 2), height: Math.floor(h / 3), channels: 3, background: "#123456" } } }])
    .jpeg({ quality: 85, ...opts })
    .toBuffer();

const seg = (marker: number, body: Buffer) => {
  const h = Buffer.alloc(4);
  h[0] = 0xff;
  h[1] = marker;
  h.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([h, body]);
};
const exif = () => seg(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), Buffer.from("MM\0*\0\0\0\x08GPS-LAT-37.5", "latin1")]));
const com = () => seg(0xfe, Buffer.from("secret comment", "latin1"));
const jfif = (thumb = 0) => {
  const body = Buffer.concat([Buffer.from("JFIF\0", "latin1"), Buffer.from([1, 1, 0, 0, 1, 0, 1, thumb, thumb]), Buffer.alloc(thumb * thumb * 3)]);
  return seg(0xe0, body);
};

/** Offsets of every SOS marker (0xFFDA cannot appear unstuffed inside entropy-coded data). */
const sosOffsets = (b: Buffer) => {
  const out: number[] = [];
  for (let i = 2; i + 1 < b.length; i++) if (b[i] === 0xff && b[i + 1] === 0xda) out.push(i);
  return out;
};
const insertAt = (b: Buffer, at: number, x: Buffer) => Buffer.concat([b.subarray(0, at), x, b.subarray(at)]);

describe("checkJpegStructure", () => {
  it("accepts a plain baseline JPEG and a progressive one (many scans, no metadata)", async () => {
    const plain = await img();
    expect(checkJpegStructure(plain)).toMatchObject({ ok: true, width: 120, height: 160, scans: 1 });
    const prog = await img(120, 160, { progressive: true });
    const c = checkJpegStructure(prog);
    expect(c.ok).toBe(true);
    expect(c.ok && c.scans).toBeGreaterThan(1);
    expect(await passThrough(prog)).toBe(true);
  });

  it("accepts a bare JFIF APP0 (what canvas encoders write) but not one with a thumbnail, nor two", async () => {
    const plain = await img();
    expect(checkJpegStructure(insertAt(plain, 2, jfif())).ok).toBe(true);
    expect(checkJpegStructure(insertAt(plain, 2, jfif(2)))).toEqual({ ok: false, reason: "app_segment" });
    expect(checkJpegStructure(insertAt(plain, 2, Buffer.concat([jfif(), jfif()])))).toEqual({ ok: false, reason: "app_segment" });
  });

  it("refuses EXIF at the start, late in the header, and between progressive scans", async () => {
    const plain = await img();
    expect(checkJpegStructure(insertAt(plain, 2, exif())).ok).toBe(false);
    const sos = sosOffsets(plain)[0];
    expect(checkJpegStructure(insertAt(plain, sos, exif()))).toEqual({ ok: false, reason: "app_segment" });
    const prog = await img(120, 160, { progressive: true });
    const later = sosOffsets(prog);
    expect(later.length).toBeGreaterThan(1);
    const evil = insertAt(prog, later[later.length - 1], exif());
    expect(checkJpegStructure(evil)).toEqual({ ok: false, reason: "app_segment" });
    expect(await passThrough(evil)).toBe(false);
  });

  it("refuses COM segments anywhere", async () => {
    const prog = await img(120, 160, { progressive: true });
    expect(checkJpegStructure(insertAt(prog, 2, com()))).toEqual({ ok: false, reason: "comment" });
    const later = sosOffsets(prog);
    expect(checkJpegStructure(insertAt(prog, later[1], com()))).toEqual({ ok: false, reason: "comment" });
  });

  it("refuses data after EOI (including a second JPEG), truncation and a missing EOI", async () => {
    const plain = await img();
    expect(checkJpegStructure(Buffer.concat([plain, Buffer.from("hidden")]))).toEqual({ ok: false, reason: "trailing_data" });
    expect(checkJpegStructure(Buffer.concat([plain, plain]))).toEqual({ ok: false, reason: "trailing_data" });
    expect(checkJpegStructure(Buffer.concat([plain, Buffer.from([0])]))).toEqual({ ok: false, reason: "trailing_data" });
    expect(checkJpegStructure(plain.subarray(0, plain.length - 2)).ok).toBe(false);
    expect(checkJpegStructure(plain.subarray(0, Math.floor(plain.length / 2))).ok).toBe(false);
    expect(checkJpegStructure(plain.subarray(0, 30)).ok).toBe(false);
  });

  it("refuses non-JPEG, fill bytes, an ICC profile (APP2) and other unexpected markers", async () => {
    expect(checkJpegStructure(Buffer.from("not a jpeg")).ok).toBe(false);
    expect(checkJpegStructure(Buffer.alloc(0)).ok).toBe(false);
    const plain = await img();
    expect(checkJpegStructure(insertAt(plain, 2, Buffer.from([0xff]))).ok).toBe(false); // fill byte
    const icc = await sharp(plain).withIccProfile("srgb").jpeg().toBuffer();
    expect(checkJpegStructure(icc)).toEqual({ ok: false, reason: "app_segment" });
    const dac = seg(0xcc, Buffer.from([0, 0])); // arithmetic coding conditioning table
    expect(checkJpegStructure(insertAt(plain, 2, dac))).toEqual({ ok: false, reason: "unexpected_marker" });
    const bigLen = Buffer.from(plain);
    bigLen.writeUInt16BE(0xfff0, 4); // first segment length runs past the end
    expect(checkJpegStructure(bigLen)).toEqual({ ok: false, reason: "bad_length" });
  });
});

describe("passThrough / prepareOne with adversarial inputs", () => {
  it("re-encodes metadata, trailing data and truncated files without metadata; clean files go unchanged", async () => {
    const plain = await img(400, 600);
    expect(await passThrough(plain)).toBe(true);
    expect((await prepareOne(plain)).equals(plain)).toBe(true);
    for (const evil of [
      insertAt(plain, sosOffsets(plain)[0], exif()),
      insertAt(plain, 2, com()),
      Buffer.concat([plain, Buffer.from("tail-data")]),
    ]) {
      expect(await passThrough(evil)).toBe(false);
      const out = await prepareOne(evil);
      expect(out.equals(evil)).toBe(false);
      expect(checkJpegStructure(out).ok).toBe(true);
    }
  });

  it("re-encodes a clean JPEG larger than the light-preparation caps (short side 1536, long side 3072)", async () => {
    const big = await img(1600, 1700, { quality: 30 });
    expect(checkJpegStructure(big).ok).toBe(true);
    expect(await passThrough(big)).toBe(false);
    const out = await prepareOne(big);
    const m = await sharp(out).metadata();
    expect(Math.min(m.width!, m.height!)).toBeLessThanOrEqual(1536);
    const long = await img(800, 3200, { quality: 30 });
    expect(await passThrough(long)).toBe(false);
  });

  it("re-encodes a camera-style EXIF orientation file", async () => {
    const rotated = await sharp(await img()).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    expect(await passThrough(rotated)).toBe(false);
    const out = await prepareOne(rotated);
    expect(checkJpegStructure(out).ok).toBe(true);
  });
});
