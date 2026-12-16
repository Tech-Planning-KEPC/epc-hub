// Helpers for the receipt auto-read tests (slot 8). The model is never called: ocrInfer is replaced by a fake
// InferClient (or runs in-process with a fake ModelClient).
import sharp from "sharp";
import { anonToken, fakeRequest, resetEmulators } from "../helpers";
import { bucket, db } from "../../src/lib/firebase";
import { createDraftDef } from "../../src/claimant/drafts";
import { createUploadSlotDef, releaseUploadSlotDef } from "../../src/claimant/slots";
import { setInferClient, type InferClient } from "../../src/ocr/inferClient";
import type { InferBody, InferResponse } from "../../src/ocr/infer";
import { setConsent } from "../../src/ocr/consent";
import { OCR_NOTICE_VERSION } from "../../src/ocr/constants";
import { OCR_SETTINGS_DEFAULTS } from "../../src/ocr/settings";
import { ocrHandlers } from "../../src/ocr/handlers";
import { pacificDate } from "../../src/shared/time";

export const OH = ocrHandlers;
export const IP = "203.0.113.7";
export const req = <T>(data: T, uid = "anon-1", ip = IP) => fakeRequest(data, anonToken(uid), ip);

export async function resetAll() {
  await resetEmulators();
  await bucket().deleteFiles({ force: true }).catch(() => undefined);
  fakeInfer.reset();
}

/**
 * Feature on. Defaults to the explicit consent mode so the 1.13 consent-flow tests keep running unchanged; the
 * implicit mode (the 1.14 default, OCR_SETTINGS_DEFAULTS) is covered by implicit.test.ts via enableOcrImplicit.
 */
export async function enableOcr(over: Record<string, unknown> = {}) {
  await db.doc("settings/ocr").set({ ...OCR_SETTINGS_DEFAULTS, enabled: true, consentMode: "explicit", ...over });
}

/** Feature on in the default (implicit) consent mode: no consent record needed, runs carry consentGen 0. */
export async function enableOcrImplicit(over: Record<string, unknown> = {}) {
  await db.doc("settings/ocr").set({ ...OCR_SETTINGS_DEFAULTS, enabled: true, ...over });
}

export async function newDraft(uid = "anon-1") {
  const r = await createDraftDef.handler(req({}, uid));
  return r.draftId as string;
}

export async function receiptJpeg(seed: number, w = 160, h = 240) {
  return sharp({ create: { width: w, height: h, channels: 3, background: { r: seed % 256, g: (seed * 7) % 256, b: (seed * 13) % 256 } } })
    .jpeg()
    .toBuffer();
}

export async function uploadPhoto(uid: string, draftId: string, buf?: Buffer, contentType: "image/jpeg" | "application/pdf" = "image/jpeg") {
  const bytes = buf ?? (await receiptJpeg(Math.floor(Math.random() * 1000)));
  const s = await createUploadSlotDef.handler(req({ draftId, sizeBytes: bytes.length, contentType }, uid));
  await bucket().file(s.path).save(bytes, { resumable: false, contentType });
  return s.slotId as string;
}

export async function releaseSlot(uid: string, draftId: string, slotId: string) {
  await releaseUploadSlotDef.handler(req({ draftId, slotId }, uid));
}

let rid = 0;
export const newRid = (p = "rq") => `${p}_${Date.now().toString(36)}_${++rid}`;

/** Turn consent on for the draft (current notice, current gen). Returns the new gen. */
export async function consentOn(uid: string, draftId: string): Promise<number> {
  const cur = (await db.doc(`drafts/${draftId}/ocr/_consent`).get()).data();
  const r = await setConsent(uid, IP, { draftId, on: true, noticeVersion: OCR_NOTICE_VERSION, expectedGen: cur?.consentGen ?? 0, requestId: newRid("c") });
  if (!r.accepted) throw new Error(`consent refused: ${r.reason}`);
  return r.consentGen;
}

export async function consentOff(uid: string, draftId: string): Promise<number> {
  const r = await setConsent(uid, IP, { draftId, on: false, noticeVersion: "old", expectedGen: 0, requestId: newRid("c") });
  return r.consentGen;
}

export const today = () => pacificDate(new Date());

/** A clean receipt answer from the fake ocrInfer. */
export const okAnswer = (over: Partial<NonNullable<InferResponse["result"]>> = {}): InferResponse => ({
  code: "ok",
  result: { totalAmount: "12.34", currency: "USD", date: today(), merchant: "Costco Wholesale #123", multipleReceipts: false, ...over },
  usage: { inputTokens: 1000, outputTokens: 50, latencyMs: 5 },
});

/** Fake ocrInfer: records every body, answers with `behave` (may wait on a gate). */
export const fakeInfer = {
  calls: [] as InferBody[],
  behave: (async () => okAnswer()) as (b: InferBody) => Promise<InferResponse>,
  reset() {
    this.calls = [];
    this.behave = async () => okAnswer();
    const client: InferClient = {
      infer: async (b) => {
        this.calls.push(b);
        return this.behave(b);
      },
    };
    setInferClient(client);
  },
};

/** A promise you can open later (to hold a model call in flight). */
export function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}

export async function errReason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e: any) {
    return e?.details?.reason ?? e?.message;
  }
  return "no_error";
}

export const startReq = (draftId: string, slotIds: string[], consentGen: number, requestId = newRid()) => ({
  mode: "start" as const,
  draftId,
  slotIds,
  requestId,
  consentGen,
});

export async function runDocs(draftId: string) {
  const snap = await db.collection(`drafts/${draftId}/ocr`).get();
  return snap.docs.filter((d) => d.id.startsWith("r_")).map((d) => ({ id: d.id, ...(d.data() as any) }));
}

export async function quotaCount(prefix: string) {
  const snap = await db.collection("ocrQuota").get();
  return snap.docs.filter((d) => d.id.startsWith(prefix)).reduce((s, d) => s + Number(d.get("count") ?? 0), 0);
}

/** Call a deployed-shape callable through its HTTP wrapper (App Check and auth checks run before our code). */
export async function callRaw(fn: any, data: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const h: Record<string, string> = { "content-type": "application/json", ...headers };
    const reqObj: any = {
      method: "POST",
      headers: h,
      header: (k: string) => h[k.toLowerCase()],
      get: (k: string) => h[k.toLowerCase()],
      body: { data },
      rawBody: Buffer.from(JSON.stringify({ data })),
      url: "/",
      originalUrl: "/",
    };
    let status = 200;
    const res: any = {
      statusCode: 200,
      status(c: number) { status = c; this.statusCode = c; return this; },
      setHeader() { return this; },
      set() { return this; },
      header() { return this; },
      getHeader() { return undefined; },
      on() { return this; },
      send(b: any) { resolve({ status, body: b }); return this; },
      json(b: any) { resolve({ status, body: b }); return this; },
      end(b?: any) { resolve({ status, body: b }); return this; },
    };
    Promise.resolve(fn(reqObj, res)).catch((e: unknown) => resolve({ status: 500, body: String(e) }));
  });
}
