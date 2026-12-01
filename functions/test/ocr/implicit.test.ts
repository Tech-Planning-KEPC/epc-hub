// settings/ocr.consentMode (design 6.9.1 사진 전송 안내와 동의, 1.14 / Q46). Implicit mode (the default, also when the
// field is missing): no per-draft consent record is needed, the common check skips the consent part, runs carry
// consentGen 0, status/lookup treat consent as satisfied. Explicit mode keeps the 1.13 flow (suggest.test.ts and
// consent.test.ts run in explicit mode).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../src/lib/firebase";
import { runKeyOf } from "../../src/ocr/model";
import { OCR_SETTINGS_DEFAULTS, getOcrSettings } from "../../src/ocr/settings";
import {
  IP,
  OH,
  consentOff,
  consentOn,
  enableOcr,
  enableOcrImplicit,
  fakeInfer,
  newDraft,
  newRid,
  receiptJpeg,
  req,
  resetAll,
  runDocs,
  uploadPhoto,
} from "./util";

let d: string;
let s1: string;

beforeEach(async () => {
  await resetAll();
  d = await newDraft();
  s1 = await uploadPhoto("anon-1", d, await receiptJpeg(1));
});
afterEach(() => vi.restoreAllMocks());

/** A start the 1.14 screen sends: no consentGen at all. */
const startNoGen = (slotIds = [s1], draftId = d, uid = "anon-1") =>
  OH.suggestReceiptFields(req({ mode: "start", draftId, slotIds, requestId: newRid() }, uid, IP));
const startGen = (consentGen: number, slotIds = [s1]) =>
  OH.suggestReceiptFields(req({ mode: "start", draftId: d, slotIds, requestId: newRid(), consentGen }, "anon-1", IP));
const status = (slotIds = [s1], runRef?: string | null) =>
  OH.suggestReceiptFields(req({ mode: "status", draftId: d, slotIds, runRef: runRef ?? null, requestId: newRid() }, "anon-1"));

describe("implicit consent mode (default)", () => {
  it("is the default and applies when the field is missing", async () => {
    expect(OCR_SETTINGS_DEFAULTS.consentMode).toBe("implicit");
    const { consentMode, ...noMode } = OCR_SETTINGS_DEFAULTS;
    expect(consentMode).toBe("implicit");
    await db.doc("settings/ocr").set({ ...noMode, enabled: true });
    expect((await getOcrSettings()).consentMode).toBe("implicit");
    // No consent record anywhere: the read still happens.
    expect((await db.doc(`drafts/${d}/ocr/_consent`).get()).exists).toBe(false);
    expect(await startNoGen()).toMatchObject({ status: "ok", totalCents: 1234 });
    expect(fakeInfer.calls).toHaveLength(1);
  });

  it("reads without a consent record; the run carries consentGen 0 and the key uses 0", async () => {
    await enableOcrImplicit();
    const r = await startNoGen();
    expect(r.status).toBe("ok");
    const [run] = await runDocs(d);
    expect(run.consentGen).toBe(0);
    expect(r.runRef).toBe(runKeyOf(run.slots, await getOcrSettings(), 0));
    expect((await db.doc(`drafts/${d}/ocr/_consent`).get()).exists).toBe(false);
  });

  it("a consentGen from an older screen is ignored (same run key, no second model call)", async () => {
    await enableOcrImplicit();
    const a = await startGen(7);
    const b = await startNoGen();
    const c = await startGen(0);
    expect(a.status).toBe("ok");
    expect([b.runRef, c.runRef]).toEqual([a.runRef, a.runRef]);
    expect(fakeInfer.calls).toHaveLength(1);
  });

  it("an old consent record (even off) is not consulted", async () => {
    await enableOcrImplicit();
    await consentOff("anon-1", d);
    expect((await startNoGen()).status).toBe("ok");
    expect((await runDocs(d))[0].consentGen).toBe(0);
  });

  it("status by runRef and the lost-response lookup treat consent as satisfied", async () => {
    await enableOcrImplicit();
    const a = await startNoGen();
    expect(await status([s1], a.runRef)).toMatchObject({ status: "ok", runRef: a.runRef, runId: a.runId, totalCents: 1234 });
    expect(await status([s1])).toMatchObject({ status: "ok", runRef: a.runRef });
    expect(fakeInfer.calls).toHaveLength(1);
  });

  it("still disabled when the feature is off", async () => {
    await enableOcrImplicit({ enabled: false });
    expect((await startNoGen()).status).toBe("disabled");
    expect((await status()).status).toBe("disabled");
    expect(fakeInfer.calls).toHaveLength(0);
  });

  it("switching the mode (operator, generation +1) makes earlier runs stale both ways", async () => {
    await enableOcrImplicit();
    const a = await startNoGen();
    // implicit -> explicit: the run of the implicit mode is stale; without consent nothing is read.
    await db.doc("settings/ocr").update({ consentMode: "explicit", generation: 2 });
    expect(await status([s1], a.runRef)).toMatchObject({ status: "stale", totalCents: null });
    expect((await startNoGen()).status).toBe("stale");
    const g = await consentOn("anon-1", d);
    const b = await startGen(g);
    expect(b.status).toBe("ok");
    expect(b.runRef).not.toBe(a.runRef);
    // explicit -> implicit: the explicit run is stale; a new implicit read is a new run.
    await db.doc("settings/ocr").update({ consentMode: "implicit", generation: 3 });
    expect(await status([s1], b.runRef)).toMatchObject({ status: "stale" });
    const c = await startNoGen();
    expect(c.status).toBe("ok");
    expect(new Set([a.runRef, b.runRef, c.runRef]).size).toBe(3);
    expect(fakeInfer.calls).toHaveLength(3);
  });
});

describe("explicit consent mode keeps the 1.13 flow", () => {
  it("needs a consent record and the screen's gen; a start without consentGen is stale", async () => {
    await enableOcr(); // explicit
    expect((await startNoGen()).status).toBe("stale");
    expect((await startGen(0)).status).toBe("stale");
    expect((await status()).status).toBe("stale");
    const g = await consentOn("anon-1", d);
    expect((await startNoGen()).status).toBe("stale");
    const r = await startGen(g);
    expect(r.status).toBe("ok");
    expect((await runDocs(d))[0].consentGen).toBe(g);
    expect(fakeInfer.calls).toHaveLength(1);
  });
});
