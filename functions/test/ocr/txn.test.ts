// 1.17 거래 식별 정보 (design 6.8 "② 보조 판정", 6.9.4 지시, 6.9.5 검증): settings and modes, prompt/schema only on
// request, 6.9.5 rows, HMAC, server-only storage on the run, checkpoints, no leak to responses or logs.
import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../src/lib/firebase";
import {
  TXN_KEY_VERSION,
  effectiveTxnMode,
  hashTxn,
  hmacTxn,
  loadRunTxnEvidence,
  normalizeTxn,
  normalizeTxnId,
  parseTxnSettings,
  readTxnSettings,
  runTxnEvidence,
  txnComparable,
  txnModeAllows,
} from "../../src/lib/txnMatch";
import { pickFields } from "../../src/ocr/validate";
import { OCR_ENDPOINT_HOST, OCR_LIMITS, OCR_PREPROC_VERSION, OCR_RESPONSE_SCHEMA_VERSION } from "../../src/ocr/constants";
import { sha256Hex } from "../../src/lib/links";
import { checkInferBody, fakeModelClient, inferCore, setModelClient, vertexRequestBody, OCR_TXN_PROMPT } from "../../src/ocr/infer";
import { setInferClient } from "../../src/ocr/inferClient";
import { specHashOf } from "../../src/ocr/model";
import type { InferResponse } from "../../src/ocr/infer";
import { IP, OH, enableOcrImplicit, fakeInfer, gate, newDraft, newRid, okAnswer, receiptJpeg, req, resetAll, runDocs, uploadPhoto } from "./util";

const KEY = "test-txn-match-key-not-secret-0123456789";
let savedKey: string | undefined;
beforeAll(() => {
  savedKey = process.env.TXN_MATCH_KEY;
  process.env.TXN_MATCH_KEY = KEY;
});
afterAll(() => {
  if (savedKey === undefined) delete process.env.TXN_MATCH_KEY;
  else process.env.TXN_MATCH_KEY = savedKey;
});

// ---------- pure ----------

describe("settings and modes (6.8 단계 적용, 모드 확인 시점)", () => {
  it("parse: missing/unknown = off; types filtered; scope numbers/strings only", () => {
    expect(parseTxnSettings(undefined)).toEqual({ mode: "off", types: [], scope: null });
    expect(parseTxnSettings({ txnMatch: "maybe" }).mode).toBe("off");
    const s = parseTxnSettings({ txnMatch: "record", txnMatchTypes: ["approval", "phone", "approval", "invoice"], txnMatchScope: { untilMs: 5, departmentCodes: ["D1", 3] } });
    expect(s).toEqual({ mode: "record", types: ["approval", "invoice"], scope: { untilMs: 5, departmentCodes: ["D1"] } });
  });
  it("pilot scope: time window always; departments only when the caller knows the department", () => {
    const s = parseTxnSettings({ txnMatch: "warn", txnMatchScope: { fromMs: 100, untilMs: 200, departmentCodes: ["D1"] } });
    expect(effectiveTxnMode(s, 99)).toBe("off");
    expect(effectiveTxnMode(s, 150)).toBe("warn");
    expect(effectiveTxnMode(s, 200)).toBe("off");
    expect(effectiveTxnMode(s, 150, "D1")).toBe("warn");
    expect(effectiveTxnMode(s, 150, "D2")).toBe("off");
    expect(effectiveTxnMode(s, 150, null)).toBe("off");
  });
  it("stage table", () => {
    const t = (m: any) => (["extract", "store", "judge", "display", "autoPass"] as const).map((st) => txnModeAllows(m, st));
    expect(t("off")).toEqual([false, false, false, false, false]);
    expect(t("record")).toEqual([true, true, true, false, false]);
    expect(t("warn")).toEqual([true, true, true, true, false]);
    expect(t("on")).toEqual([true, true, true, true, true]);
  });
});

describe("validation rows (6.9.5) and normalization (txn-norm-v1)", () => {
  const norm = (raw: any, multipleReceipts = false, otherStrings: unknown[] = []) => normalizeTxn(raw, { multipleReceipts, otherStrings });
  it("ids: typed keys only, upper-case A-Z0-9, 4..32 with a digit", () => {
    const r = norm({ transactionIds: { approval: "ab-12 3c", reference: "REF#000123", phone: "12345678", invoice: "ABCDEF", receipt: "12", transaction: "x".repeat(31) + "1" + "y" } });
    expect(r.ids).toEqual({ approval: "AB123C", reference: "REF000123" });
    expect(normalizeTxnId("１２３４５")).toBeNull(); // full-width digits: NFKC, then a 5-digit ZIP shape
    expect(normalizeTxnId("A1234")).toBe("A1234");
  });
  it("ids: phone shapes, postal codes, masked digits and card-number runs are dropped (that value only)", () => {
    for (const bad of ["(555) 123-4567", "555-123-4567", "555.123.4567", "+1 555 123 4567", "02-123-4567", "1-800-555-1234", "90210", "90210-1234", "CA 90210", "****1234", "XXXX1234", "4111 1111 1111 1111", "4111111111111111", "AB4111111111111111"]) {
      expect(normalizeTxnId(bad), bad).toBeNull();
    }
    const r = norm({ transactionIds: { approval: "555-123-4567", reference: "R12345" } });
    expect(r.ids).toEqual({ reference: "R12345" });
  });
  it("time: HH:MM 00:00..23:59 only", () => {
    expect(norm({ paymentTime: "00:00" }).time).toBe("00:00");
    expect(norm({ paymentTime: "23:59" }).time).toBe("23:59");
    for (const bad of ["24:00", "9:05", "12:60", "12:30 PM", "1230", 1230]) expect(norm({ paymentTime: bad }).time).toBeNull();
  });
  it("card: exactly 4 digits with a basis; a 13..19 digit run anywhere drops every card value", () => {
    expect(norm({ cardLast4: "1234", cardLast4Basis: "masked" }).card).toBe("1234");
    expect(norm({ cardLast4: "1234", cardLast4Basis: "labeled" }).card).toBe("1234");
    expect(norm({ cardLast4: "1234", cardLast4Basis: null }).card).toBeNull();
    expect(norm({ cardLast4: "1234", cardLast4Basis: "guess" }).card).toBeNull();
    expect(norm({ cardLast4: "12345", cardLast4Basis: "masked" }).card).toBeNull();
    expect(norm({ cardLast4: "****1234", cardLast4Basis: "masked" }).card).toBeNull();
    const susp = norm({ transactionIds: { approval: "4111-1111-1111-1111", reference: "R12345" }, cardLast4: "1111", cardLast4Basis: "masked", paymentTime: "10:00" });
    expect(susp).toEqual({ ids: { reference: "R12345" }, time: "10:00", card: null });
    expect(norm({ cardLast4: "1111", cardLast4Basis: "masked" }, false, ["VISA 4111111111111111"]).card).toBeNull();
  });
  it("multipleReceipts empties the transaction fields too", () => {
    expect(norm({ transactionIds: { approval: "A12345" }, paymentTime: "10:00", cardLast4: "1234", cardLast4Basis: "masked" }, true)).toEqual({ ids: {}, time: null, card: null });
  });
});

describe("HMAC (txn-v1)", () => {
  it("input is txn-v1|kind|type|value; kinds and types are separated", () => {
    const want = createHmac("sha256", KEY).update("txn-v1|id|approval|A12345").digest("base64url");
    expect(hmacTxn(KEY, "id", "approval", "A12345")).toBe(want);
    expect(hmacTxn(KEY, "id", "reference", "A12345")).not.toBe(want);
    const h = hashTxn({ ids: { approval: "A12345" }, time: "10:00", card: "1234" }, KEY);
    expect(h).toEqual({ keyVersion: TXN_KEY_VERSION, ids: { approval: want }, time: hmacTxn(KEY, "time", "payment", "10:00"), card: hmacTxn(KEY, "card", "last4", "1234") });
    expect(JSON.stringify(h)).not.toMatch(/A12345|10:00|1234"/);
  });
  it("comparable only with the same hash/norm/key versions", () => {
    const a = { v: "txn-v1" as const, norm: "txn-norm-v1" as const, keyVersion: 1 };
    expect(txnComparable(a, { ...a })).toBe(true);
    expect(txnComparable(a, { ...a, keyVersion: 2 })).toBe(false);
  });
});

describe("ocrInfer asks only on request (6.9.4)", () => {
  afterEach(() => setModelClient(null));
  it("prompt and schema: base without txn; txn fields with txn; 384 tokens both ways", () => {
    const img = [Buffer.from([0xff, 0xd8, 0xff])];
    const a = vertexRequestBody(img) as any;
    const b = vertexRequestBody(img, true) as any;
    expect(a.systemInstruction.parts[0].text).not.toContain("transactionIds");
    expect(Object.keys(a.generationConfig.responseSchema.properties)).toEqual(["totalAmount", "currency", "date", "merchant", "multipleReceipts"]);
    expect(b.systemInstruction.parts[0].text).toContain(OCR_TXN_PROMPT);
    expect(b.generationConfig.responseSchema.properties).toHaveProperty("transactionIds.properties.approval");
    expect(b.generationConfig.responseSchema.properties.cardLast4Basis.enum).toEqual(["masked", "labeled"]);
    expect(a.generationConfig.maxOutputTokens).toBe(384);
    expect(OCR_LIMITS.maxOutputTokens).toBe(384);
  });
  it("body: txn must be boolean; pickFields drops txn fields unless asked", async () => {
    const img = (await receiptJpeg(1)).toString("base64");
    const ok = { modelId: "gemini-3.1-flash-lite", deadlineAt: Date.now() + 20_000, images: [img] };
    expect(checkInferBody(ok, Date.now())?.txn).toBe(false);
    expect(checkInferBody({ ...ok, txn: true }, Date.now())?.txn).toBe(true);
    expect(checkInferBody({ ...ok, txn: "yes" }, Date.now())).toBeNull();
    const raw = { totalAmount: "1.00", currency: "USD", date: null, merchant: "A", multipleReceipts: false, transactionIds: { approval: "A1", phone: "x" }, paymentTime: "10:00", cardLast4: "1234", cardLast4Basis: "masked" };
    expect(pickFields(raw)).not.toHaveProperty("transactionIds");
    expect(pickFields(raw, true)).toMatchObject({ transactionIds: { approval: "A1" }, paymentTime: "10:00", cardLast4: "1234", cardLast4Basis: "masked" });
    expect(pickFields(raw, true)!.transactionIds).not.toHaveProperty("phone");
    expect(pickFields({ ...raw, paymentTime: 5, transactionIds: [] }, true)).toMatchObject({ paymentTime: null, transactionIds: null });
  });
  it("core passes the flag to the model; the fake model answers sample values only when asked, deterministically", async () => {
    const img = await receiptJpeg(4);
    const plain = JSON.parse((await fakeModelClient().generate({ modelId: "m", images: [img], timeoutMs: 1000 })).text);
    expect(plain).not.toHaveProperty("transactionIds");
    const a = await fakeModelClient().generate({ modelId: "m", images: [img], timeoutMs: 1000, txn: true });
    const b = await fakeModelClient().generate({ modelId: "m", images: [img], timeoutMs: 1000, txn: true });
    expect(a).toEqual(b);
    const v = JSON.parse(a.text);
    expect(normalizeTxn(v, { multipleReceipts: false }).ids.approval).toMatch(/^AP\d{6}$/);
    const seen: (boolean | undefined)[] = [];
    setModelClient({ generate: async (r) => (seen.push(r.txn), fakeModelClient().generate(r)) });
    const body = { modelId: "gemini-3.1-flash-lite", deadlineAt: Date.now() + 20_000, images: [img.toString("base64")] };
    expect((await inferCore(body)).result).not.toHaveProperty("transactionIds");
    expect((await inferCore({ ...body, txn: true })).result).toHaveProperty("transactionIds.approval");
    expect(seen).toEqual([false, true]);
  });
  it("spec version moved (old cached results are not mixed)", () => {
    expect(OCR_RESPONSE_SCHEMA_VERSION).toBe("ocr-schema-v2");
    const old = sha256Hex(JSON.stringify(["spec", "gemini-3.1-flash-lite", OCR_ENDPOINT_HOST, "ocr-prompt-v1", OCR_PREPROC_VERSION, "ocr-schema-v1"])).slice(0, 40);
    expect(specHashOf({ model: "gemini-3.1-flash-lite", promptVersion: "ocr-prompt-v1" })).not.toBe(old);
  });
});

describe("runTxnEvidence (contract for the judgment)", () => {
  const slots = [{ slotId: "s1", path: "uploads/u/d/s1", generation: "11" }];
  const base: any = { status: "done", slots, txnServer: { v: "txn-v1", keyVersion: TXN_KEY_VERSION, norm: "txn-norm-v1", rule: "txn-rule-v1", mode: "record", ids: { approval: "h" }, time: null, card: null } };
  it("known only for a done run of exactly the card's photo set with current versions", () => {
    expect(runTxnEvidence(base, slots)).toMatchObject({ known: true, evidence: { ids: { approval: "h" }, mode: "record" } });
    expect(runTxnEvidence(undefined, slots)).toEqual({ known: false, reason: "no_run" });
    expect(runTxnEvidence({ ...base, status: "running" }, slots)).toEqual({ known: false, reason: "not_done" });
    expect(runTxnEvidence(base, [{ ...slots[0], generation: "12" }])).toEqual({ known: false, reason: "slots_mismatch" });
    expect(runTxnEvidence(base, [...slots, { slotId: "s2", path: "uploads/u/d/s2", generation: "1" }])).toEqual({ known: false, reason: "slots_mismatch" });
    expect(runTxnEvidence({ ...base, txnServer: undefined }, slots)).toEqual({ known: false, reason: "not_recorded" });
    expect(runTxnEvidence({ ...base, txnServer: { ...base.txnServer, keyVersion: 99 } }, slots)).toEqual({ known: false, reason: "version" });
  });
});

// ---------- emulator: suggestReceiptFields ----------

const TXN_ANSWER = (over: Record<string, unknown> = {}): InferResponse =>
  ({
    ...okAnswer(),
    result: { ...okAnswer().result!, transactionIds: { approval: "APPR-778899", reference: "REF 4455" }, paymentTime: "14:05", cardLast4: "9876", cardLast4Basis: "masked", ...over },
  }) as InferResponse;
const RAW = ["APPR-778899", "APPR778899", "778899", "REF 4455", "REF4455", "14:05", "9876"];

let d: string;
let s1: string;
const setMode = (txnMatch: string, extra: Record<string, unknown> = {}) => db.doc("settings/features").set({ txnMatch, ...extra }, { merge: true });
const start = (slotIds = [s1]) => OH.suggestReceiptFields(req({ mode: "start", draftId: d, slotIds, requestId: newRid() }, "anon-1", IP));
const status = (runRef: string | null = null) => OH.suggestReceiptFields(req({ mode: "status", draftId: d, slotIds: [s1], runRef, requestId: newRid() }, "anon-1", IP));

describe("suggestReceiptFields: extraction and storage by mode", () => {
  beforeEach(async () => {
    await resetAll();
    await enableOcrImplicit();
    d = await newDraft();
    s1 = await uploadPhoto("anon-1", d, await receiptJpeg(1));
    fakeInfer.behave = async (b) => (b.txn ? TXN_ANSWER() : okAnswer());
  });
  afterEach(() => vi.restoreAllMocks());

  it("off (default): not asked, nothing stored", async () => {
    const r = await start();
    expect(r.status).toBe("ok");
    expect(fakeInfer.calls[0]).not.toHaveProperty("txn");
    const [run] = await runDocs(d);
    expect(run.txnServer).toBeUndefined();
    expect(run.txnAsked).toBeUndefined();
    expect((await loadRunTxnEvidence(d, r.runRef, run.slots)).known).toBe(false);
  });

  for (const mode of ["record", "warn", "on"]) {
    it(`${mode}: asked; HMACs stored server-only; responses carry only the public fields`, async () => {
      await setMode(mode);
      const r = await start();
      expect(fakeInfer.calls[0].txn).toBe(true);
      const [run] = await runDocs(d);
      expect(run.txnAsked).toBe(true);
      expect(run.txnServer).toMatchObject({
        v: "txn-v1",
        keyVersion: TXN_KEY_VERSION,
        norm: "txn-norm-v1",
        rule: "txn-rule-v1",
        mode,
        ids: { approval: hmacTxn(KEY, "id", "approval", "APPR778899"), reference: hmacTxn(KEY, "id", "reference", "REF4455") },
        time: hmacTxn(KEY, "time", "payment", "14:05"),
        card: hmacTxn(KEY, "card", "last4", "9876"),
      });
      expect(run.txnServer.createdAt).toBeDefined();
      // No plain value anywhere in the stored doc.
      const stored = JSON.stringify(run);
      for (const v of RAW) expect(stored).not.toContain(v);
      // Every client response: exactly the public keys, no txn field, no value, no HMAC.
      const cached = await start();
      const st = await status(r.runRef);
      const lost = await status(null);
      const PUBLIC = ["requestId", "runRef", "runId", "status", "canRetry", "retryAfter", "totalCents", "receiptDate", "merchant"].sort();
      for (const x of [r, cached, st, lost]) {
        expect(Object.keys(x).sort()).toEqual(PUBLIC);
        const j = JSON.stringify(x);
        for (const bad of [...RAW, "txn", run.txnServer.ids.approval, run.txnServer.time, run.txnServer.card]) expect(j).not.toContain(bad);
      }
      expect(cached.status).toBe("ok");
      // Contract for the judgment.
      const ev = await loadRunTxnEvidence(d, r.runRef, run.slots);
      expect(ev).toMatchObject({ known: true, evidence: { ids: run.txnServer.ids, time: run.txnServer.time, card: run.txnServer.card, mode } });
      expect(await loadRunTxnEvidence(d, r.runRef, run.slots.map((p: any) => ({ ...p, generation: "1" })))).toEqual({ known: false, reason: "slots_mismatch" });
      expect(await loadRunTxnEvidence(d, "nope", run.slots)).toEqual({ known: false, reason: "bad_ref" });
      const inTx = await db.runTransaction((tx) => loadRunTxnEvidence(d, r.runRef, run.slots, tx));
      expect(inTx.known).toBe(true);
    });
  }

  it("validation applies before HMAC: bad values dropped; card-number run drops the card value; multipleReceipts stores empty evidence", async () => {
    await setMode("record");
    fakeInfer.behave = async () => TXN_ANSWER({ transactionIds: { approval: "555-123-4567", invoice: "4111 1111 1111 1111", receipt: "R-1001" }, paymentTime: "25:00" });
    await start();
    let [run] = await runDocs(d);
    expect(run.txnServer).toMatchObject({ ids: { receipt: hmacTxn(KEY, "id", "receipt", "R1001") }, time: null, card: null });
    expect(Object.keys(run.txnServer.ids)).toEqual(["receipt"]);
    const s2 = await uploadPhoto("anon-1", d, await receiptJpeg(2));
    fakeInfer.behave = async () => TXN_ANSWER({ multipleReceipts: true });
    const r2 = await start([s2]);
    expect(r2).toMatchObject({ status: "unreadable", totalCents: null, receiptDate: null, merchant: null });
    run = (await runDocs(d)).find((x) => x.slots[0].slotId === s2);
    expect(run.txnServer).toMatchObject({ ids: {}, time: null, card: null });
  });

  it("bad response while asked: nothing stored", async () => {
    await setMode("record");
    fakeInfer.behave = async () => ({ code: "bad_response", usage: { inputTokens: 1, outputTokens: 1, latencyMs: 1 } });
    expect((await start()).status).toBe("unreadable");
    const [run] = await runDocs(d);
    expect(run.txnServer).toBeUndefined();
  });

  it("checkpoint before asking: out of the pilot window or no key -> not asked", async () => {
    await setMode("record", { txnMatchScope: { untilMs: Date.now() - 1 } });
    await start();
    expect(fakeInfer.calls[0]).not.toHaveProperty("txn");
    expect((await runDocs(d))[0].txnServer).toBeUndefined();
    await setMode("record", { txnMatchScope: { untilMs: Date.now() + 3_600_000 } });
    const s2 = await uploadPhoto("anon-1", d, await receiptJpeg(2));
    const saved = process.env.TXN_MATCH_KEY;
    process.env.TXN_MATCH_KEY = "short";
    try {
      await start([s2]);
    } finally {
      process.env.TXN_MATCH_KEY = saved;
    }
    expect(fakeInfer.calls[1]).not.toHaveProperty("txn");
    const s3 = await uploadPhoto("anon-1", d, await receiptJpeg(3));
    await start([s3]);
    expect(fakeInfer.calls[2].txn).toBe(true);
  });

  it("checkpoint before storing: mode turned off (or scope ended) while the model was reading -> discarded", async () => {
    await setMode("record");
    const g = gate();
    fakeInfer.behave = async () => {
      await g.p;
      return TXN_ANSWER();
    };
    const p = start();
    while (fakeInfer.calls.length === 0) await new Promise((r) => setTimeout(r, 10));
    await setMode("off");
    g.open();
    const r = await p;
    expect(r.status).toBe("ok"); // the public values are unaffected
    const [run] = await runDocs(d);
    expect(run.txnAsked).toBe(true);
    expect(run.txnServer).toBeUndefined();
    // Scope variant.
    const s2 = await uploadPhoto("anon-1", d, await receiptJpeg(2));
    await setMode("warn");
    const g2 = gate();
    fakeInfer.behave = async () => {
      await g2.p;
      return TXN_ANSWER();
    };
    const p2 = start([s2]);
    while (fakeInfer.calls.length === 1) await new Promise((r) => setTimeout(r, 10));
    await setMode("warn", { txnMatchScope: { untilMs: Date.now() - 1 } });
    g2.open();
    await p2;
    expect((await runDocs(d)).find((x) => x.slots[0].slotId === s2).txnServer).toBeUndefined();
    expect((await readTxnSettings()).mode).toBe("warn");
  });

  it("logs never carry transaction values or their HMACs", async () => {
    await setMode("record");
    const lines: string[] = [];
    const cap = (...a: unknown[]) => void lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    const { logger } = await import("firebase-functions/v2");
    for (const m of ["debug", "info", "log", "warn", "error"] as const) {
      vi.spyOn(logger as any, m).mockImplementation(cap as any);
      vi.spyOn(console, m).mockImplementation(cap as any);
    }
    const so = vi.spyOn(process.stdout, "write").mockImplementation(((c: any) => (lines.push(String(c)), true)) as any);
    const se = vi.spyOn(process.stderr, "write").mockImplementation(((c: any) => (lines.push(String(c)), true)) as any);
    // Through the in-process ocrInfer with a model that answers transaction values.
    setInferClient(null);
    process.env.OCR_FAKE = "1";
    setModelClient({
      async generate(r) {
        return { finishReason: "STOP", text: JSON.stringify({ ...TXN_ANSWER().result, txnEcho: r.txn }), inputTokens: 10, outputTokens: 5 };
      },
    });
    try {
      expect((await start()).status).toBe("ok");
    } finally {
      delete process.env.OCR_FAKE;
      setModelClient(null);
      fakeInfer.reset();
      so.mockRestore();
      se.mockRestore();
    }
    const [run] = await runDocs(d);
    expect(run.txnServer?.ids?.approval).toBeTruthy();
    const all = lines.join("\n");
    for (const bad of [...RAW, run.txnServer.ids.approval, run.txnServer.time, run.txnServer.card, KEY]) expect(all).not.toContain(bad);
  });
});
