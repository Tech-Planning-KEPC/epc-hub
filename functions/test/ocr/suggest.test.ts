// suggestReceiptFields (design 6.9.3, 6.9.5, 6.9.6; 14장 영수증 자동 읽기 rows, 13~16차 server parts).
// ocrInfer is replaced by fakeInfer (never Vertex AI).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { jpegHasMetadata, OCR_PREP } from "../../src/ocr/prep";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { OCR_LIMITS } from "../../src/ocr/constants";
import { usageRefs } from "../../src/ocr/quota";
import { setInferClient } from "../../src/ocr/inferClient";
import { setModelClient } from "../../src/ocr/infer";
import {
  IP,
  OH,
  consentOff,
  consentOn,
  enableOcr,
  errReason,
  fakeInfer,
  gate,
  newDraft,
  newRid,
  okAnswer,
  quotaCount,
  receiptJpeg,
  releaseSlot,
  req,
  resetAll,
  runDocs,
  startReq,
  today,
  uploadPhoto,
} from "./util";

let d: string;
let s1: string;
let gen: number;

beforeEach(async () => {
  await resetAll();
  await enableOcr();
  d = await newDraft();
  s1 = await uploadPhoto("anon-1", d, await receiptJpeg(1));
  gen = await consentOn("anon-1", d);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const start = (slotIds = [s1], g = gen, uid = "anon-1", ip = IP, draftId = d) => OH.suggestReceiptFields(req(startReq(draftId, slotIds, g), uid, ip));
const status = (slotIds = [s1], runRef?: string | null, uid = "anon-1", draftId = d) =>
  OH.suggestReceiptFields(req({ mode: "status", draftId, slotIds, runRef: runRef ?? null, requestId: newRid() }, uid));
const retry = (runRef: string, retryOfRunId: string, retryId = newRid("t"), slotIds = [s1]) =>
  OH.suggestReceiptFields(req({ mode: "retry", draftId: d, slotIds, runRef, retryOfRunId, retryId, requestId: newRid() }));

describe("start", () => {
  it("reads once, validates, stores the run and charges the five usage counters", async () => {
    const r = await start();
    expect(r).toMatchObject({ status: "ok", totalCents: 1234, receiptDate: today(), merchant: "Costco Wholesale #123", canRetry: false, retryAfter: null });
    expect(r.runRef).toMatch(/^r_[0-9a-f]{48}$/);
    expect(fakeInfer.calls).toHaveLength(1);
    expect(fakeInfer.calls[0].modelId).toBe("gemini-3.1-flash-lite");
    const [run] = await runDocs(d);
    expect(run).toMatchObject({ status: "done", outcome: "ok", runId: r.runId, retryCount: 0, consentGen: gen, settingsGen: 1, inputTokens: 1000, outputTokens: 50 });
    expect(run.slots).toEqual([{ slotId: s1, path: `uploads/anon-1/${d}/${s1}`, generation: expect.any(String) }]);
    expect((await db.doc(`drafts/${d}/ocr/_usage`).get()).get("count")).toBe(1);
    expect(await quotaCount("use_church_")).toBe(2); // day + month
    expect(await quotaCount("use_uid_")).toBe(1);
    expect(await quotaCount("use_ip_")).toBe(1);
  });

  it("same run key again returns the stored result without a model call or a charge; slot order does not matter", async () => {
    const s2 = await uploadPhoto("anon-1", d, await receiptJpeg(2));
    const a = await start([s1, s2]);
    const b = await start([s2, s1]);
    expect(b).toMatchObject({ runRef: a.runRef, runId: a.runId, status: "ok" });
    expect(fakeInfer.calls).toHaveLength(1);
    expect(fakeInfer.calls[0].images).toHaveLength(2);
    expect((await db.doc(`drafts/${d}/ocr/_usage`).get()).get("count")).toBe(1);
  });

  it("concurrent calls for the same key: one reservation, one model call, the others get pending", async () => {
    const g = gate();
    fakeInfer.behave = async () => {
      await g.p;
      return okAnswer();
    };
    const all = Promise.all([start(), start(), start()]);
    await vi.waitFor(() => expect(fakeInfer.calls.length).toBe(1), { timeout: 15000 });
    // While the model call is in flight, another call for the key answers pending.
    const pend = await start();
    expect(pend).toMatchObject({ status: "pending", canRetry: false, totalCents: null });
    expect(pend.retryAfter).toBeGreaterThan(Date.now());
    g.open();
    const rs = await all;
    expect(fakeInfer.calls).toHaveLength(1);
    // Contending reservations either saw the running run (pending) or, if they lost the race long enough, the result.
    expect(rs.every((r) => r.status === "ok" || r.status === "pending")).toBe(true);
    expect(new Set(rs.map((r) => r.runId)).size).toBe(1);
    expect((await db.doc(`drafts/${d}/ocr/_usage`).get()).get("count")).toBe(1);
  });

  it("consent: none / off / an older consent gen -> stale and nothing is sent", async () => {
    const d2 = await newDraft();
    const s = await uploadPhoto("anon-1", d2, await receiptJpeg(5));
    expect((await start([s], 0, "anon-1", IP, d2)).status).toBe("stale");
    await consentOff("anon-1", d);
    expect((await start([s1], gen + 1)).status).toBe("stale");
    const g2 = await consentOn("anon-1", d);
    // A start made under the previous consent arrives after re-on.
    expect((await start([s1], gen)).status).toBe("stale");
    expect(fakeInfer.calls).toHaveLength(0);
    expect((await start([s1], g2)).status).toBe("ok");
  });

  it("settings disabled -> disabled; the consent of another draft is never used", async () => {
    await db.doc("settings/ocr").update({ enabled: false });
    expect((await start()).status).toBe("disabled");
    await db.doc("settings/ocr").update({ enabled: true });
    const d2 = await newDraft();
    const s = await uploadPhoto("anon-1", d2, await receiptJpeg(6));
    expect((await start([s], gen, "anon-1", IP, d2)).status).toBe("stale");
    expect(fakeInfer.calls).toHaveLength(0);
  });

  it("deployed without OCR_INFER_URL -> disabled before any reservation (no quota, no run, no model call)", async () => {
    const saved = process.env.OCR_INFER_URL;
    delete process.env.OCR_INFER_URL;
    delete process.env.OCR_FAKE;
    setInferClient(null);
    try {
      expect((await start()).status).toBe("disabled");
      const runs = await db.collection(`drafts/${d}/ocr`).get();
      expect(runs.docs.map((x) => x.id).filter((id) => id.startsWith("r_"))).toEqual([]);
      const used = await Promise.all(Object.values(usageRefs(d, "anon-1", IP, Date.now())).map((r) => r.get()));
      expect(used.filter((x) => x.exists)).toHaveLength(0);
    } finally {
      if (saved !== undefined) process.env.OCR_INFER_URL = saved;
      fakeInfer.reset();
    }
    expect((await start()).status).toBe("ok");
  });

  it("refuses PDF slots, duplicate slot ids, other UIDs/drafts, released and expired slots (same error, no existence leak)", async () => {
    const pdfSlot = await uploadPhoto("anon-1", d, Buffer.from("%PDF-1.4\n%%EOF"), "application/pdf");
    expect(await errReason(start([pdfSlot]))).toBe("ocr_pdf_unsupported");
    expect(await errReason(start([s1, s1]))).toBe("ocr_duplicate_slot");
    expect(await errReason(start([s1], gen, "anon-2"))).toBe("draft_not_owned");
    const d2 = await newDraft();
    const other = await uploadPhoto("anon-1", d2, await receiptJpeg(7));
    expect(await errReason(start([other]))).toBe("ocr_slot_unavailable"); // a slot of another draft
    expect(await errReason(start(["s_doesnotexist"]))).toBe("ocr_slot_unavailable");
    const s2 = await uploadPhoto("anon-1", d, await receiptJpeg(8));
    await releaseSlot("anon-1", d, s2);
    expect(await errReason(start([s2]))).toBe("ocr_slot_unavailable");
    const s3 = await uploadPhoto("anon-1", d, await receiptJpeg(9));
    await db.doc(`drafts/${d}/slots/${s3}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) });
    expect(await errReason(start([s3]))).toBe("ocr_slot_unavailable");
    const s4 = await uploadPhoto("anon-1", d, await receiptJpeg(10));
    await bucket().file(`uploads/anon-1/${d}/${s4}`).delete();
    expect(await errReason(start([s4]))).toBe("ocr_slot_unavailable");
    expect(await errReason(start([s1, s2, s3, s4]))).toBe("invalid_input");
    expect(fakeInfer.calls).toHaveLength(0);
  });

  it("draft locked, submitted, cleaning or expired -> refused before anything is sent", async () => {
    await db.doc(`drafts/${d}`).update({ lock: { lockId: "l_x", version: 1, expiresAt: Timestamp.fromMillis(Date.now() + 60_000) } });
    expect(await errReason(start())).toBe("submit_in_progress");
    await db.doc(`drafts/${d}`).update({ lock: null, status: "cleaning" });
    expect(await errReason(start())).toBe("draft_expired");
    await db.doc(`drafts/${d}`).update({ status: "submitted" });
    expect(await errReason(start())).toBe("draft_submitted");
    expect(fakeInfer.calls).toHaveLength(0);
  });

  it("validation table is applied to the model answer; multiple receipts empty all values", async () => {
    fakeInfer.behave = async () => okAnswer({ totalAmount: "-3.00", currency: "USD", date: "2099-01-01", merchant: "  H마트 Irvine  " });
    expect(await start()).toMatchObject({ status: "partial", totalCents: null, receiptDate: null, merchant: "H마트 Irvine" });
    const s2 = await uploadPhoto("anon-1", d, await receiptJpeg(11));
    fakeInfer.behave = async () => okAnswer({ multipleReceipts: true });
    expect(await start([s2])).toMatchObject({ status: "unreadable", totalCents: null, receiptDate: null, merchant: null, canRetry: false });
    const s3 = await uploadPhoto("anon-1", d, await receiptJpeg(12));
    fakeInfer.behave = async () => ({ code: "bad_response", usage: { inputTokens: 1, outputTokens: 256, latencyMs: 1 } });
    expect(await start([s3])).toMatchObject({ status: "unreadable", canRetry: false });
    const s4 = await uploadPhoto("anon-1", d, await receiptJpeg(13));
    fakeInfer.behave = async () => okAnswer({ totalAmount: "12.34", currency: "KRW" });
    expect(await start([s4])).toMatchObject({ status: "partial", totalCents: null });
  });

  it("images that need processing (metadata) go out as plain JPEGs within 1.5MB each (light prep), 3 photos together", async () => {
    // Uploads carrying metadata are not passed through (1.14 pass-through applies only to plain screen JPEGs).
    const exif = (b: Buffer) => sharp(b).withMetadata({ exif: { IFD0: { Copyright: "x" } } }).jpeg().toBuffer();
    await releaseSlot("anon-1", d, s1);
    s1 = await uploadPhoto("anon-1", d, await exif(await receiptJpeg(13)));
    const s2 = await uploadPhoto("anon-1", d, await exif(await receiptJpeg(14, 1200, 3000)));
    const s3 = await uploadPhoto("anon-1", d, await exif(await receiptJpeg(15)));
    await start([s1, s2, s3]);
    const imgs = fakeInfer.calls[0].images.map((b) => Buffer.from(b, "base64"));
    expect(imgs).toHaveLength(3);
    for (const b of imgs) {
      expect(b.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
      expect(b.length).toBeLessThanOrEqual(OCR_LIMITS.maxImageBytes);
      expect(jpegHasMetadata(b)).toBe(false);
      const m = await sharp(b).metadata();
      expect(Math.min(m.width!, m.height!)).toBeLessThanOrEqual(OCR_PREP.maxShort);
      expect(Math.max(m.width!, m.height!)).toBeLessThanOrEqual(OCR_PREP.maxLong);
    }
  });

  it("a slot typed as photo whose bytes are a PDF ends failed without a model call", async () => {
    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF");
    const s2 = await uploadPhoto("anon-1", d, pdfBytes, "image/jpeg");
    const r = await start([s2]);
    expect(r).toMatchObject({ status: "failed", canRetry: true });
    expect(fakeInfer.calls).toHaveLength(0);
    expect((await runDocs(d)).find((x) => x.status === "failed")?.endCode).toBe("prep_not_image");
  });

  it("model errors -> failed with retry info; another start does not make a new run", async () => {
    fakeInfer.behave = async () => ({ code: "model_unavailable", usage: { inputTokens: 0, outputTokens: 0, latencyMs: 1 } });
    const r = await start();
    expect(r).toMatchObject({ status: "failed", canRetry: true });
    expect(r.retryAfter).toBeLessThanOrEqual(Date.now());
    const again = await start();
    expect(again).toMatchObject({ status: "failed", runId: r.runId });
    expect(fakeInfer.calls).toHaveLength(1);
  });
});

describe("usage limits (6.9.3 사용량 한도)", () => {
  const fill = async (ref: FirebaseFirestore.DocumentReference, count: number) =>
    ref.set({ count, expiresAt: Timestamp.fromMillis(Date.now() + 86_400_000) });

  it("draft 40, UID/day 60, IP/day 300 (shared by every UID on the IP): over -> limited, nothing written", async () => {
    const refs = usageRefs(d, "anon-1", IP, Date.now());
    await fill(refs.draft, 40);
    expect((await start()).status).toBe("limited");
    await fill(refs.draft, 39);
    await fill(refs.uidDay, 60);
    expect((await start()).status).toBe("limited");
    await fill(refs.uidDay, 59);
    await fill(refs.ipDay, 300);
    // Another UID on the same IP is limited too.
    const d2 = await newDraft("anon-2");
    const s = await uploadPhoto("anon-2", d2, await receiptJpeg(20));
    const g2 = await consentOn("anon-2", d2);
    expect((await start([s], g2, "anon-2", IP, d2)).status).toBe("limited");
    expect((await start()).status).toBe("limited");
    expect(await runDocs(d)).toHaveLength(0);
    expect(fakeInfer.calls).toHaveLength(0);
    await fill(refs.ipDay, 299);
    expect((await start()).status).toBe("ok");
    expect((await refs.draft.get()).get("count")).toBe(40);
  });

  it("church day/month limits; two drafts racing for the last unit: exactly one model call", async () => {
    await enableOcr({ dailyLimit: 1 });
    const d2 = await newDraft("anon-2");
    const sB = await uploadPhoto("anon-2", d2, await receiptJpeg(21));
    const gB = await consentOn("anon-2", d2);
    const rs = await Promise.all([start(), start([sB], gB, "anon-2", "198.51.100.2", d2)]);
    expect(rs.map((r) => r.status).sort()).toEqual(["limited", "ok"]);
    expect(fakeInfer.calls).toHaveLength(1);
    await enableOcr({ dailyLimit: 300, monthlyLimit: 1 });
    const s2 = await uploadPhoto("anon-1", d, await receiptJpeg(22));
    expect((await start([s2])).status).toBe("limited");
  });

  it("counters roll over at Pacific midnight and month end (DST-safe keys)", async () => {
    const at = (iso: string) => usageRefs(d, "u", "ip", Date.parse(iso));
    expect(at("2026-12-01T07:59:59Z").churchDay.id).toBe("use_church_2026-11-30");
    expect(at("2026-12-01T08:00:00Z").churchDay.id).toBe("use_church_2026-12-01");
    expect(at("2026-12-01T07:59:59Z").churchMonth.id).toBe("use_church_2026-11");
    expect(at("2026-12-01T08:00:00Z").churchMonth.id).toBe("use_church_2026-12");
    // DST: PDT midnight is 07:00Z, PST midnight 08:00Z.
    expect(at("2026-11-01T06:59:59Z").churchDay.id).toBe("use_church_2026-10-31");
    expect(at("2026-11-01T07:00:00Z").churchDay.id).toBe("use_church_2026-11-01");
    expect(at("2026-11-02T07:59:59Z").churchDay.id).toBe("use_church_2026-11-01");
    expect(at("2026-03-08T07:59:59Z").churchDay.id).toBe("use_church_2026-03-07");
    expect(at("2026-03-09T06:59:59Z").churchDay.id).toBe("use_church_2026-03-08");
    expect(at("2026-03-09T07:00:00Z").churchDay.id).toBe("use_church_2026-03-09");
  });

  it("daily limit reached before Pacific midnight allows a new run right after it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T07:59:00Z")); // Nov 30, 23:59 PST
    await enableOcr({ dailyLimit: 1 });
    const dd = await newDraft("anon-3");
    const a = await uploadPhoto("anon-3", dd, await receiptJpeg(30));
    const b = await uploadPhoto("anon-3", dd, await receiptJpeg(31));
    const g = await consentOn("anon-3", dd);
    expect((await start([a], g, "anon-3", IP, dd)).status).toBe("ok");
    expect((await start([b], g, "anon-3", IP, dd)).status).toBe("limited");
    vi.setSystemTime(new Date("2026-12-01T08:00:30Z")); // Dec 1, 00:00 PST
    expect((await start([b], g, "anon-3", IP, dd)).status).toBe("ok");
  });
});

describe("entry limits (before Storage and the model)", () => {
  it("start/retry: UID 30 per 10 min, counted on cached answers too; status has its own bucket", async () => {
    for (let i = 0; i < OCR_LIMITS.entryStartUid; i++) expect((await start()).status).toBe("ok");
    expect((await start()).status).toBe("limited");
    expect(fakeInfer.calls).toHaveLength(1);
    const r = await status();
    expect(r.status).toBe("ok");
  });

  it("status: UID 120 per 10 min, then limited", async () => {
    await start();
    for (let i = 0; i < OCR_LIMITS.entryStatusUid - 1; i++) await status();
    expect((await status()).status).toBe("ok");
    expect((await status()).status).toBe("limited");
  }, 120_000);
});

describe("status (read only)", () => {
  it("never creates a run, touches Storage, or charges usage; no result -> stale without values", async () => {
    const spy = vi.spyOn(bucket(), "file");
    const r = await status();
    expect(r).toMatchObject({ status: "stale", runRef: null, totalCents: null, canRetry: false });
    expect(spy).not.toHaveBeenCalled();
    expect(await runDocs(d)).toHaveLength(0);
    expect(fakeInfer.calls).toHaveLength(0);
    expect(await quotaCount("use_")).toBe(0);
    expect(await quotaCount("entry_status_")).toBe(2);
  });

  it("by runRef and by the lost-response lookup (current consent/settings gen only)", async () => {
    const a = await start();
    const before = await quotaCount("use_");
    expect(await status([s1], a.runRef)).toMatchObject({ status: "ok", runRef: a.runRef, runId: a.runId, totalCents: 1234 });
    expect(await status([s1])).toMatchObject({ status: "ok", runRef: a.runRef });
    expect(await quotaCount("use_")).toBe(before);
    // Off and on again with the same notice: the old run is stale for both kinds of lookup.
    await consentOff("anon-1", d);
    expect(await status([s1], a.runRef)).toMatchObject({ status: "stale", totalCents: null });
    const g2 = await consentOn("anon-1", d);
    expect(await status([s1], a.runRef)).toMatchObject({ status: "stale", totalCents: null, merchant: null });
    expect(await status([s1])).toMatchObject({ status: "stale", runRef: null });
    // A new read under the new consent is a new run.
    const b = await start([s1], g2);
    expect(b.runRef).not.toBe(a.runRef);
    expect(fakeInfer.calls).toHaveLength(2);
  });

  it("settings generation change and spec change -> stale, no extra charge", async () => {
    const a = await start();
    await db.doc("settings/ocr").update({ generation: 2 });
    expect(await status([s1], a.runRef)).toMatchObject({ status: "stale", totalCents: null });
    expect(await status([s1])).toMatchObject({ status: "stale" });
    await db.doc("settings/ocr").update({ generation: 1 });
    // A run made under another spec (e.g. an older deploy's preprocessing) is stale for both lookups.
    await db.doc(`drafts/${d}/ocr/${a.runRef}`).update({ specHash: "old-spec" });
    expect(await status([s1], a.runRef)).toMatchObject({ status: "stale" });
    expect(await status([s1])).toMatchObject({ status: "stale" });
    expect(await quotaCount("use_church_")).toBe(2);
  });

  it("lost-response lookup: newest startedAt, ties by runId", async () => {
    const a = await start();
    const doc = (await db.doc(`drafts/${d}/ocr/${a.runRef}`).get()).data()!;
    // "-" is the smallest character of the base64url run ids, so this tie always sorts first (random ids may start
    // with "-" too, so "u_0..." was flaky).
    await db.doc(`drafts/${d}/ocr/r_${"0".repeat(48)}`).set({ ...doc, runId: "u_----------", result: { totalCents: 1, receiptDate: null, merchant: null }, outcome: "partial" });
    expect(await status([s1])).toMatchObject({ runId: "u_----------", totalCents: 1 });
    await db.doc(`drafts/${d}/ocr/r_${"1".repeat(48)}`).set({ ...doc, runId: "u_zzzzzzzzzz", startedAt: Timestamp.fromMillis(doc.startedAt.toMillis() + 1) });
    expect(await status([s1])).toMatchObject({ runId: "u_zzzzzzzzzz" });
  });

  it("released slot, other UID or another slot set: no result and no hint that one exists", async () => {
    const a = await start();
    const s2 = await uploadPhoto("anon-1", d, await receiptJpeg(40));
    expect(await status([s2], a.runRef)).toMatchObject({ status: "stale", totalCents: null, runRef: null });
    expect(await errReason(status([s1], a.runRef, "anon-2"))).toBe("draft_not_owned");
    await releaseSlot("anon-1", d, s1);
    expect(await errReason(status([s1], a.runRef))).toBe("ocr_slot_unavailable");
    expect(await errReason(status([s1]))).toBe("ocr_slot_unavailable");
  });

  it("running within the lease -> pending with retryAfter; past the lease -> expired + canRetry", async () => {
    const a = await start();
    await db.doc(`drafts/${d}/ocr/${a.runRef}`).update({ status: "running", leaseUntil: Timestamp.fromMillis(Date.now() + 30_000) });
    const p = await status([s1], a.runRef);
    expect(p).toMatchObject({ status: "pending", canRetry: false, totalCents: null });
    expect(p.retryAfter).toBeGreaterThan(Date.now());
    await db.doc(`drafts/${d}/ocr/${a.runRef}`).update({ leaseUntil: Timestamp.fromMillis(Date.now() - 1) });
    expect(await status([s1], a.runRef)).toMatchObject({ status: "expired", canRetry: true });
    // A start right after the lease ends does not charge or start a new run.
    expect(await start()).toMatchObject({ status: "expired", canRetry: true });
    expect(fakeInfer.calls).toHaveLength(1);
  });

  it("disabled settings -> disabled", async () => {
    await db.doc("settings/ocr").update({ enabled: false });
    expect((await status()).status).toBe("disabled");
  });
});

describe("retry contract (6.9.3 재시도 조건, 재전송)", () => {
  const failOnce = () => {
    let n = 0;
    fakeInfer.behave = async () => (n++ === 0 ? { code: "timeout", usage: { inputTokens: 0, outputTokens: 0, latencyMs: 1 } } : okAnswer());
  };

  it("retry of a failed run with its runId makes a new run (charged); the run key stays", async () => {
    failOnce();
    const a = await start();
    expect(a.status).toBe("failed");
    const r = await retry(a.runRef!, a.runId!);
    expect(r).toMatchObject({ status: "ok", runRef: a.runRef });
    expect(r.runId).not.toBe(a.runId);
    expect(fakeInfer.calls).toHaveLength(2);
    expect((await db.doc(`drafts/${d}/ocr/_usage`).get()).get("count")).toBe(2);
    const [run] = await runDocs(d);
    expect(run).toMatchObject({ retryCount: 1, retries: [{ runId: r.runId }] });
  });

  it("refused: no run for the key, another retryOfRunId, done runs, live leases", async () => {
    // A runRef that is not the current key of these slots: stale, nothing reserved.
    expect(await retry(`r_${"a".repeat(48)}`, "u_aaaaaaaaaa")).toMatchObject({ status: "stale", runId: null });
    const s2 = await uploadPhoto("anon-1", d, await receiptJpeg(50));
    const a = await start();
    // The current key without a run doc: refused (only start makes a first run).
    const saved = (await db.doc(`drafts/${d}/ocr/${a.runRef}`).get()).data()!;
    await db.doc(`drafts/${d}/ocr/${a.runRef}`).delete();
    expect(await errReason(retry(a.runRef!, a.runId!))).toBe("ocr_retry_not_allowed");
    await db.doc(`drafts/${d}/ocr/${a.runRef}`).set(saved);
    expect(a.status).toBe("ok");
    expect(await errReason(retry(a.runRef!, a.runId!))).toBe("ocr_retry_not_allowed"); // done: never
    await db.doc(`drafts/${d}/ocr/${a.runRef}`).update({ status: "failed" });
    expect(await errReason(retry(a.runRef!, "u_otherrunid0"))).toBe("ocr_retry_not_allowed");
    await db.doc(`drafts/${d}/ocr/${a.runRef}`).update({ status: "running", leaseUntil: Timestamp.fromMillis(Date.now() + 60_000) });
    expect(await errReason(retry(a.runRef!, a.runId!))).toBe("ocr_retry_not_allowed");
    // A retry for a key that never ran (s2) is refused: only start makes the first run.
    const st = await status([s2]);
    expect(st.status).toBe("stale");
    expect(fakeInfer.calls).toHaveLength(1);
  });

  it("at most two retries; an expired running run after two retries cannot be retried (same table)", async () => {
    fakeInfer.behave = async () => ({ code: "model_unavailable", usage: { inputTokens: 0, outputTokens: 0, latencyMs: 1 } });
    const a = await start();
    const r1 = await retry(a.runRef!, a.runId!);
    expect(r1).toMatchObject({ status: "failed", canRetry: true });
    const r2 = await retry(a.runRef!, r1.runId!);
    expect(r2).toMatchObject({ status: "failed", canRetry: false, retryAfter: null });
    expect(await errReason(retry(a.runRef!, r2.runId!))).toBe("ocr_retry_not_allowed");
    await db.doc(`drafts/${d}/ocr/${a.runRef}`).update({ status: "running", leaseUntil: Timestamp.fromMillis(Date.now() - 1) });
    expect(await status([s1], a.runRef)).toMatchObject({ status: "expired", canRetry: false, retryAfter: null });
    expect(await errReason(retry(a.runRef!, r2.runId!))).toBe("ocr_retry_not_allowed");
    expect(fakeInfer.calls).toHaveLength(3);
  });

  it("same retryId again returns the current state; a late first retryId after the second retry too", async () => {
    fakeInfer.behave = async () => ({ code: "model_unavailable", usage: { inputTokens: 0, outputTokens: 0, latencyMs: 1 } });
    const a = await start();
    const t1 = newRid("t");
    const r1 = await retry(a.runRef!, a.runId!, t1);
    const again = await retry(a.runRef!, a.runId!, t1);
    expect(again).toMatchObject({ runId: r1.runId, status: "failed" });
    const r2 = await retry(a.runRef!, r1.runId!);
    const late = await retry(a.runRef!, a.runId!, t1);
    expect(late).toMatchObject({ runId: r2.runId });
    expect(fakeInfer.calls).toHaveLength(3);
  });

  it("two different retryIds at the same moment for the same failure: one reservation", async () => {
    failOnce();
    const a = await start();
    const rs = await Promise.allSettled([retry(a.runRef!, a.runId!), retry(a.runRef!, a.runId!)]);
    expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(rs.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(fakeInfer.calls).toHaveLength(2);
  });

  it("expired running run: start answers expired; retry makes the new run; the old run's late end never overwrites it", async () => {
    const g = gate();
    fakeInfer.behave = async () => {
      await g.p;
      return okAnswer({ merchant: "Late Shop" });
    };
    const first = start();
    await vi.waitFor(() => expect(fakeInfer.calls.length).toBe(1), { timeout: 15000 });
    const [run] = await runDocs(d);
    await db.doc(`drafts/${d}/ocr/${run.id}`).update({ leaseUntil: Timestamp.fromMillis(Date.now() - 1) });
    expect(await start()).toMatchObject({ status: "expired", canRetry: true });
    fakeInfer.behave = async () => okAnswer({ merchant: "New Shop" });
    const r = await retry(run.id, run.runId);
    expect(r).toMatchObject({ status: "ok", merchant: "New Shop" });
    g.open();
    expect(await first).toMatchObject({ status: "discarded", totalCents: null, merchant: null });
    const [after] = await runDocs(d);
    expect(after).toMatchObject({ runId: r.runId, status: "done", result: { merchant: "New Shop" } });
  });

  it("retry after a settings change -> stale", async () => {
    failOnce();
    const a = await start();
    await db.doc("settings/ocr").update({ generation: 5 });
    expect(await retry(a.runRef!, a.runId!)).toMatchObject({ status: "stale" });
    expect(fakeInfer.calls).toHaveLength(1);
  });
});

describe("result commit only for the own run (6.9.3 step 8)", () => {
  async function inFlight(change: () => Promise<unknown>) {
    const g = gate();
    fakeInfer.behave = async () => {
      await g.p;
      return okAnswer();
    };
    const p = start();
    await vi.waitFor(() => expect(fakeInfer.calls.length).toBe(1), { timeout: 15000 });
    await change();
    g.open();
    return p;
  }

  it("consent off while reading -> discarded, values never stored or returned", async () => {
    const r = await inFlight(() => consentOff("anon-1", d));
    expect(r).toMatchObject({ status: "discarded", totalCents: null, merchant: null });
    const [run] = await runDocs(d);
    expect(run).toMatchObject({ status: "discarded", result: null });
  });

  it("admin off then on again while reading -> discarded (settings generation)", async () => {
    const r = await inFlight(async () => {
      await db.doc("settings/ocr").update({ enabled: false, generation: 2 });
      await db.doc("settings/ocr").update({ enabled: true, generation: 3 });
    });
    expect(r.status).toBe("discarded");
    expect((await runDocs(d))[0].result).toBeNull();
  });

  it("submit lock, slot release or draft expiry while reading -> discarded", async () => {
    const r1 = await inFlight(() => db.doc(`drafts/${d}`).update({ lock: { lockId: "l_x", version: 1, expiresAt: Timestamp.fromMillis(Date.now() + 60_000) } }));
    expect(r1.status).toBe("discarded");
    await db.doc(`drafts/${d}`).update({ lock: null });
    const s2 = await uploadPhoto("anon-1", d, await receiptJpeg(60));
    fakeInfer.calls = [];
    const g = gate();
    fakeInfer.behave = async () => {
      await g.p;
      return okAnswer();
    };
    const p = start([s2]);
    await vi.waitFor(() => expect(fakeInfer.calls.length).toBe(1), { timeout: 15000 });
    await releaseSlot("anon-1", d, s2);
    g.open();
    expect((await p).status).toBe("discarded");
  });

  it("cleaning started or draft deleted while reading -> nothing is written (no resurrected docs)", async () => {
    const r = await inFlight(() => db.doc(`drafts/${d}`).update({ status: "cleaning" }));
    expect(r.status).toBe("discarded");
    expect((await runDocs(d))[0].status).toBe("running");

    await resetAll();
    await enableOcr();
    d = await newDraft();
    s1 = await uploadPhoto("anon-1", d, await receiptJpeg(61));
    gen = await consentOn("anon-1", d);
    const r2 = await inFlight(async () => {
      await db.recursiveDelete(db.doc(`drafts/${d}`));
    });
    expect(r2.status).toBe("discarded");
    expect((await db.collection(`drafts/${d}/ocr`).get()).size).toBe(0);
  });
});

describe("privacy: logs never carry images, values, paths or SDK messages (6.9.6)", () => {
  it("spies every log channel through a full run, a model error and a bad response", async () => {
    const lines: string[] = [];
    const cap = (...a: unknown[]) => {
      lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    };
    const { logger } = await import("firebase-functions/v2");
    for (const m of ["debug", "info", "log", "warn", "error"] as const) {
      vi.spyOn(logger as any, m).mockImplementation(cap as any);
      vi.spyOn(console, m).mockImplementation(cap as any);
    }
    const so = vi.spyOn(process.stdout, "write").mockImplementation(((c: any) => (lines.push(String(c)), true)) as any);
    const se = vi.spyOn(process.stderr, "write").mockImplementation(((c: any) => (lines.push(String(c)), true)) as any);
    // Go through the in-process ocrInfer with a fake model so its logging is covered too.
    setInferClient(null);
    process.env.OCR_FAKE = "1";
    let mode = 0;
    setModelClient({
      async generate() {
        if (mode === 1) throw new Error("SDK said: SECRET-BODY uploads/anon-1 4242");
        return {
          finishReason: "STOP",
          text: mode === 2 ? "garbage SECRET-RAW 4242" : JSON.stringify({ totalAmount: "42.42", currency: "USD", date: today(), merchant: "SECRET MERCHANT 4242", multipleReceipts: false, cardLast4: "4242" }),
          inputTokens: 10,
          outputTokens: 5,
        };
      },
    });
    try {
      const r = await start();
      expect(r).toMatchObject({ status: "ok", merchant: "SECRET MERCHANT 4242" });
      mode = 1;
      const s2 = await uploadPhoto("anon-1", d, await receiptJpeg(70));
      expect((await start([s2])).status).toBe("failed");
      mode = 2;
      const s3 = await uploadPhoto("anon-1", d, await receiptJpeg(71));
      expect((await start([s3])).status).toBe("unreadable");
    } finally {
      delete process.env.OCR_FAKE;
      setModelClient(null);
      fakeInfer.reset();
      so.mockRestore();
      se.mockRestore();
    }
    const all = lines.join("\n");
    expect(all).toMatch(/ocr_infer|ocr_run/); // something was logged
    for (const bad of ["SECRET", "4242", "42.42", "uploads/", d, "/9j/", "Costco"]) expect(all).not.toContain(bad);
    // Run docs keep values but never the raw model text or extra fields.
    const docs = JSON.stringify(await runDocs(d));
    expect(docs).not.toContain("SECRET-RAW");
    expect(docs).not.toContain("cardLast4");
  });
});
