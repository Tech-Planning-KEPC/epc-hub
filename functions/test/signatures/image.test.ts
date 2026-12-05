import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  extractSignaturePixels, normalizeDrawnSignature, prepareSignaturePhoto, SIGNATURE_MAX_PNG, validSignatureBox,
} from "../../src/signatures/image";
import { parseSignatureModelText } from "../../src/signatures/infer";

const template = (marks: string, background = "") => Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360">${background}${marks}</svg>`,
);
const mark = '<path d="M100 190C134 150 146 221 181 180S233 153 254 196S324 219 356 172" fill="none" stroke="#122236" stroke-width="7" stroke-linecap="round"/>';
const white = '<rect width="480" height="360" fill="#fff"/>';
const png = async (marks = mark, fill = "") => (await sharp(template(marks, fill)).png().toBuffer()).toString("base64");

describe("signature images", () => {
  it("normalizes a drawn signature to cropped transparent PNG and discards input metadata", async () => {
    const withMetadata = await sharp(template(mark)).withMetadata({ density: 300 }).png().toBuffer();
    const { png: result, hash } = await normalizeDrawnSignature(withMetadata.toString("base64"));
    const meta = await sharp(result).metadata();
    expect(meta.hasAlpha).toBe(true);
    expect(meta.exif).toBeUndefined();
    expect(meta.width).toBeLessThan(480);
    expect(meta.height).toBeLessThan(360);
    expect(result.length).toBeLessThanOrEqual(SIGNATURE_MAX_PNG);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects blank canvases, unexpected formats, oversized dimensions and malformed base64", async () => {
    await expect(normalizeDrawnSignature(await png("", white))).rejects.toMatchObject({ details: { reason: "signature_image_blank" } });
    await expect(prepareSignaturePhoto(template(mark).toString("base64"))).rejects.toMatchObject({ details: { reason: "signature_image_invalid" } });
    const tooWide = await sharp({ create: { width: 1601, height: 100, channels: 3, background: "#fff" } }).png().toBuffer();
    await expect(prepareSignaturePhoto(tooWide.toString("base64"))).rejects.toMatchObject({ details: { reason: "signature_image_invalid" } });
    await expect(prepareSignaturePhoto("AA== ")).rejects.toMatchObject({ details: { reason: "signature_image_invalid" } });
  });

  it("respects model box and rejects lines, outside ink and border clipping", async () => {
    const candidate = await prepareSignaturePhoto(await png(mark, white));
    const preview = await extractSignaturePixels(candidate, [350, 185, 650, 770]);
    const meta = await sharp(preview.png).metadata();
    expect(meta.hasAlpha).toBe(true);
    const line = await prepareSignaturePhoto(await png(mark + '<path d="M90 225H369" stroke="#000" stroke-width="5"/>', white));
    await expect(extractSignaturePixels(line, [350, 185, 650, 770])).rejects.toMatchObject({ details: { reason: "signature_extraction_unsuitable" } });
    const note = await prepareSignaturePhoto(await png(mark + '<rect x="12" y="25" width="70" height="30" fill="#333"/>', white));
    await expect(extractSignaturePixels(note, [350, 185, 650, 770])).rejects.toMatchObject({ details: { reason: "signature_extraction_unsuitable" } });
    await expect(extractSignaturePixels(candidate, [10, 185, 650, 770])).rejects.toMatchObject({ details: { reason: "signature_extraction_unsuitable" } });
  });

  it("keeps the signature on shadowed paper and leaves isolated outside specks out of the result", async () => {
    const shading = '<defs><linearGradient id="paper"><stop stop-color="#eee"/><stop offset="1" stop-color="#696969"/></linearGradient></defs><rect width="480" height="360" fill="url(#paper)"/>';
    const smallMarks = '<circle cx="38" cy="42" r="3"/><circle cx="415" cy="292" r="3"/>';
    const candidate = await prepareSignaturePhoto(await png(mark + smallMarks, shading));
    const modelImage = sharp(candidate.png);
    expect((await modelImage.metadata()).format).toBe("png");
    expect([...new Set(await modelImage.removeAlpha().raw().toBuffer())].sort((a, b) => a - b)).toEqual([0, 255]);
    const sentAgain = await prepareSignaturePhoto(candidate.png.toString("base64"));
    expect(sentAgain.pixels.data.equals(candidate.pixels.data)).toBe(true);
    const { png: preview } = await extractSignaturePixels(candidate, [350, 185, 650, 770]);
    const { data, info } = await sharp(preview).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const visible = data.filter((alpha, index) => index % 4 === 3 && alpha >= 32).length;
    expect(visible).toBeGreaterThan(info.width * info.height * 0.02);
    expect(visible).toBeLessThan(info.width * info.height * 0.2);
    expect(data[3]).toBe(0);
  });

  it("accepts one nullable integer box and drops malformed or overbroad model output", () => {
    expect(validSignatureBox([42, 82, 299, 751])).toBe(true);
    expect(validSignatureBox([-1, 82, 299, 751])).toBe(false);
    expect(validSignatureBox([300, 82, 299, 751])).toBe(false);
    expect(validSignatureBox([12, 12, 12, 22])).toBe(false);
    expect(validSignatureBox([42.4, 82, 299, 1001])).toBe(false);
    expect(parseSignatureModelText('{"box":null}')).toEqual({ code: "ok", box: null });
    expect(parseSignatureModelText('{"box":[42,82,299,751]}')).toMatchObject({ code: "ok", box: [42, 82, 299, 751] });
    expect(parseSignatureModelText('{"box":[42,82,299,751],"text":"discard"}')).toEqual({ code: "bad_response" });
  });
});
