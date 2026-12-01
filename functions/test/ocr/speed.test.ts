// Speed-ups (design 6.9.3 깨우기, 6.9.3 step 5 pass-through): warm-up pings and sending the screen's small,
// metadata-free JPEG to the model as is.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { db } from "../../src/lib/firebase";
import { setInferClient } from "../../src/ocr/inferClient";
import { jpegHasMetadata, passThrough, prepareOne } from "../../src/ocr/prep";
import { OCR_LIMITS } from "../../src/ocr/constants";
import { enableOcrImplicit, fakeInfer, newDraft, newRid, OH, req, resetAll, runDocs, uploadPhoto } from "./util";

const warmCalls: number[] = [];
function useWarmCounter() {
  fakeInfer.reset();
  setInferClient({
    infer: async (b) => {
      fakeInfer.calls.push(b);
      return fakeInfer.behave(b);
    },
    warm: async () => {
      warmCalls.push(Date.now());
    },
  });
}

describe("warm-up mode", () => {
  beforeEach(async () => {
    await resetAll();
    warmCalls.length = 0;
    useWarmCounter();
  });
  afterAll(() => setInferClient(null));

  it("pings ocrInfer without Storage, model, run docs or usage counters", async () => {
    await enableOcrImplicit();
    const draftId = await newDraft();
    const r = await OH.suggestReceiptFields(req({ mode: "warm", draftId }));
    expect(r).toEqual({ warm: true });
    expect(warmCalls).toHaveLength(1);
    expect(fakeInfer.calls).toHaveLength(0);
    expect(await runDocs(draftId)).toHaveLength(0);
    const usage = await db.collection("ocrQuota").get();
    expect(usage.docs.every((d) => d.id.startsWith("entry_warm_"))).toBe(true);
  });

  it("does nothing when the feature is off", async () => {
    const draftId = await newDraft();
    expect(await OH.suggestReceiptFields(req({ mode: "warm", draftId }))).toEqual({ warm: false });
    expect(warmCalls).toHaveLength(0);
  });

  it("is limited per user (entry limit)", async () => {
    await enableOcrImplicit();
    const draftId = await newDraft();
    const answers = [];
    for (let i = 0; i < OCR_LIMITS.entryWarmUid + 2; i++) answers.push(await OH.suggestReceiptFields(req({ mode: "warm", draftId })));
    expect(answers.filter((a: any) => a.warm).length).toBe(OCR_LIMITS.entryWarmUid);
    expect(warmCalls).toHaveLength(OCR_LIMITS.entryWarmUid);
  });
});

describe("pass-through of the screen's JPEG", () => {
  it("detects metadata segments (EXIF) and accepts a plain JFIF", async () => {
    const plain = await sharp({ create: { width: 40, height: 60, channels: 3, background: "#fff" } }).jpeg().toBuffer();
    const withExif = await sharp(plain).withMetadata({ exif: { IFD0: { Copyright: "x" } } }).jpeg().toBuffer();
    expect(jpegHasMetadata(plain)).toBe(false);
    expect(jpegHasMetadata(withExif)).toBe(true);
    expect(jpegHasMetadata(Buffer.from("not a jpeg"))).toBe(true);
  });

  it("sends a small plain JPEG unchanged, but processes PNG / metadata / oversized input", async () => {
    const plain = await sharp({ create: { width: 400, height: 600, channels: 3, background: "#eee" } }).jpeg({ quality: 90 }).toBuffer();
    expect(await passThrough(plain)).toBe(true);
    expect((await prepareOne(plain)).equals(plain)).toBe(true);

    const withExif = await sharp(plain).withMetadata({ exif: { IFD0: { Copyright: "x" } } }).jpeg().toBuffer();
    expect(await passThrough(withExif)).toBe(false);
    const processed = await prepareOne(withExif);
    expect(processed.equals(withExif)).toBe(false);
    expect(jpegHasMetadata(processed)).toBe(false);

    const png = await sharp(plain).png().toBuffer();
    expect(await passThrough(png)).toBe(false);
  });

  it("a start with a plain upload sends those exact bytes to ocrInfer", async () => {
    await resetAll();
    await enableOcrImplicit();
    const draftId = await newDraft();
    const bytes = await sharp({ create: { width: 300, height: 500, channels: 3, background: "#ddd" } }).jpeg({ quality: 90 }).toBuffer();
    const slotId = await uploadPhoto("anon-1", draftId, bytes);
    const r: any = await OH.suggestReceiptFields(req({ mode: "start", draftId, slotIds: [slotId], requestId: newRid() }));
    expect(r.status).toBe("ok");
    expect(Buffer.from(fakeInfer.calls[0].images[0], "base64").equals(bytes)).toBe(true);
  });
});
