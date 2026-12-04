import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { db, Timestamp } from "../../src/lib/firebase";
import { extractMySignatureDef, setMySignatureConsentDef } from "../../src/signatures/extraction";
import { deleteMySignatureDef, listMySignaturesDef, saveMySignatureDef } from "../../src/signatures/library";
import { locateSignature } from "../../src/signatures/inferClient";
import { SIGNATURE_NOTICE_VERSION } from "../../src/signatures/aiConfig";
import { resetEmulators } from "../helpers";
import { as, seedOrg } from "../claims/fixtures";

vi.mock("../../src/signatures/inferClient", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/signatures/inferClient")>();
  return { ...original, locateSignature: vi.fn(original.locateSignature) };
});

const pattern = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360"><path d="M100 190C134 150 146 221 181 180S233 153 254 196S324 219 356 172" fill="none" stroke="#122236" stroke-width="7" stroke-linecap="round"/></svg>');
let holder: Awaited<ReturnType<typeof seedOrg>>["training"];
let direct: string;
let photo: string;
const q = (data: unknown) => as(holder, data);
const list = () => listMySignaturesDef.handler(q({}));
const save = (alias: string) => saveMySignatureDef.handler(q({ alias, pngBase64: direct }));
const settings = () => db.doc("settings/signature");
const writeSettings = () => settings().set({ mode: "required", generation: 2, aiEnabled: true, aiGeneration: 1 });
const consent = (agreed: boolean) => setMySignatureConsentDef.handler(q({ agreed, noticeVersion: SIGNATURE_NOTICE_VERSION }));
const start = (operationId: string, photoBase64 = photo) => extractMySignatureDef.handler(q({ mode: "start", operationId, photoBase64 }));
const status = (operationId: string) => extractMySignatureDef.handler(q({ mode: "status", operationId }));
const cancel = (operationId: string) => extractMySignatureDef.handler(q({ mode: "cancel", operationId }));
const operation = (operationId: string) => db.doc(`signatureOperations/${operationId}`).get();
const quota = async () => (await db.collection("signatureQuotas").get()).docs.map((row) => row.get("count"));

beforeEach(async () => {
  await resetEmulators();
  const org = await seedOrg();
  holder = org.training;
  direct = (await sharp(pattern).png().toBuffer()).toString("base64");
  photo = (await sharp(pattern).flatten({ background: "#ffffff" }).jpeg().toBuffer()).toString("base64");
  vi.stubEnv("SIGNATURE_AI_FAKE", "true");
  vi.mocked(locateSignature).mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe("signature library", () => {
  it("enforces five concurrent saves, preserves PNG only and records deletion before success", async () => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => save(`test-${i}`)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(5);
    const { items, canAdd } = await list();
    expect(items).toHaveLength(5);
    expect(canAdd).toBe(false);
    const { signatureId } = items[0];
    expect(await deleteMySignatureDef.handler(q({ signatureId }))).toEqual({ ok: true });
    expect(await deleteMySignatureDef.handler(q({ signatureId }))).toEqual({ ok: true });
    expect(await list()).toMatchObject({ items: expect.arrayContaining([expect.anything()]), canAdd: true });
    expect((await list()).items).toHaveLength(4);
    const ledger = (await db.collection("signatureLedgerEmulator").get()).docs;
    expect(ledger.map((row) => row.get("marker")).sort()).toEqual(["confirmed", "prepared"]);
    expect((await db.collection("signatureDeletions").get()).docs[0].get("status")).toBe("done");
  });

  it("reports occupied slots even when no stored image can be used", async () => {
    for (let index = 0; index < 5; index++) await save(`occupied-${index}`);
    const { items } = await list();
    const { signatureSubjectHash } = await import("../../src/signatures/ledger");
    await Promise.all(items.map(({ signatureId }) =>
      db.doc(`signatureRestoreBlocks/${signatureSubjectHash("saved", "training-support", 1, signatureId)}`).set({ created: true })));
    await expect(list()).resolves.toMatchObject({ items: [], canAdd: false });
    await expect(save("extra")).rejects.toMatchObject({ details: { reason: "signature_library_limit" } });
  });

  it("blocks library bytes during quarantine, restore hold and a saved-image restore block", async () => {
    const { signatureId } = await save("fixture");
    const { signatureSubjectHash } = await import("../../src/signatures/ledger");
    const id = "training-support";
    const block = db.doc(`signatureRestoreBlocks/${signatureSubjectHash("saved", id, 1, signatureId)}`);
    await block.set({ created: true });
    expect((await list()).items).toEqual([]);
    await expect(deleteMySignatureDef.handler(q({ signatureId }))).rejects.toMatchObject({ details: { reason: "signature_library_unavailable" } });
    await block.delete();
    await db.doc(`users/${id}`).update({ resettingFor: "quarantine" });
    await expect(list()).rejects.toMatchObject({ details: { reason: "signature_library_unavailable" } });
    vi.stubEnv("SIGNATURE_RESTORE_HOLD", "1");
    await expect(list()).rejects.toMatchObject({ details: { reason: "signature_restore_hold" } });
  });
});

describe("signature extraction", () => {
  it("charges once at model approval, preserves no original, and consumes preview on save", async () => {
    await expect(start(randomUUID())).rejects.toMatchObject({ details: { reason: "signature_ai_disabled" } });
    await writeSettings();
    await expect(start(randomUUID())).rejects.toMatchObject({ details: { reason: "signature_consent_required" } });
    await consent(true);
    const bad = await start(randomUUID(), Buffer.from("invalid").toString("base64"));
    expect(bad).toMatchObject({ status: "failed", reason: "signature_image_invalid" });
    expect(await quota()).toEqual([]);
    const operationId = randomUUID();
    const result = await start(operationId);
    expect(result).toMatchObject({ status: "done", pngBase64: expect.any(String) });
    expect(await start(operationId)).toEqual(result);
    expect(await status(operationId)).toEqual(result);
    expect(locateSignature).toHaveBeenCalledTimes(1);
    expect(await quota()).toEqual([1, 1, 1]);
    const doc = (await operation(operationId)).data()!;
    expect(doc).toMatchObject({ state: "done", photoHash: expect.any(String), photoBytes: expect.any(Number) });
    expect(doc.photoBase64).toBeUndefined();
    expect(doc.original).toBeUndefined();
    expect(doc.response).toBeUndefined();
    await saveMySignatureDef.handler(q({ operationId, alias: "synthetic" }));
    expect((await operation(operationId)).get("png")).toBeUndefined();
    expect((await list()).items.map((value) => value.alias)).toEqual(["synthetic"]);
  });

  it("keeps charges for rejected results and enforces the hourly cap", async () => {
    await writeSettings();
    await consent(true);
    vi.mocked(locateSignature).mockResolvedValue({ code: "bad_response" });
    for (let i = 0; i < 5; i++) {
      expect(await start(randomUUID())).toMatchObject({ status: "failed", reason: "signature_extraction_unsuitable" });
    }
    expect(await start(randomUUID())).toMatchObject({ status: "failed", reason: "signature_ai_quota" });
    expect(locateSignature).toHaveBeenCalledTimes(5);
    expect(await quota()).toEqual([5, 5, 5]);
    vi.mocked(locateSignature).mockRestore();
  });

  it.each(["consent", "mode", "ai", "notice", "cancel"] as const)("keeps a late response invisible after %s", async (change) => {
    await writeSettings();
    await consent(true);
    let release!: () => void;
    let called!: () => void;
    const pending = new Promise<void>((ok) => { release = ok; });
    const started = new Promise<void>((ok) => { called = ok; });
    vi.mocked(locateSignature).mockImplementationOnce(async () => {
      called();
      await pending;
      return { code: "ok", box: [350, 185, 650, 770] };
    });
    const id = randomUUID();
    const request = start(id);
    await started;
    try {
      expect(await status(id)).toMatchObject({ status: "pending" });
      if (change === "consent") await consent(false);
      if (change === "mode") await settings().update({ mode: "outage", generation: 3 });
      if (change === "ai") await settings().update({ aiEnabled: false, aiGeneration: 2 });
      if (change === "notice") await settings().update({ noticeVersion: "fixture-new-notice" });
      if (change === "cancel") await cancel(id);
    } finally {
      release();
    }
    expect(await request).toMatchObject({ status: change === "cancel" ? "cancelled" : "failed" });
    expect((await operation(id)).get("png")).toBeUndefined();
    expect(await quota()).toEqual([1, 1, 1]);
    await expect(saveMySignatureDef.handler(q({ operationId: id }))).rejects.toMatchObject({ details: { reason: "signature_extraction_expired" } });
  });

  it("keeps a completed preview private after expiration or during a restore hold", async () => {
    await writeSettings();
    await consent(true);
    const operationId = randomUUID();
    expect(await start(operationId)).toMatchObject({ status: "done" });
    vi.stubEnv("SIGNATURE_RESTORE_HOLD", "1");
    await expect(status(operationId)).rejects.toMatchObject({ details: { reason: "signature_restore_hold" } });
    vi.stubEnv("SIGNATURE_RESTORE_HOLD", "0");
    await db.doc(`signatureOperations/${operationId}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) });
    expect(await status(operationId)).toMatchObject({ status: "failed", reason: "signature_extraction_expired" });
    await expect(saveMySignatureDef.handler(q({ operationId }))).rejects.toMatchObject({ details: { reason: "signature_extraction_expired" } });
    expect(await quota()).toEqual([1, 1, 1]);
  });

  it("never infers for an operation cancelled before its start arrives", async () => {
    await writeSettings();
    await consent(true);
    const id = randomUUID();
    await cancel(id);
    expect(await start(id)).toMatchObject({ status: "cancelled" });
    expect(locateSignature).not.toHaveBeenCalled();
    expect(await quota()).toEqual([]);
  });
});
