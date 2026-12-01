// Auto-read data in cleanupJobs (design 6.9.8): drafts/{id}/ocr/* go with the expired draft, ocrQuota counters are
// purged 40 days after creation, orphan ocr docs are swept monthly.
import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { cleanupExpiredDrafts, cleanupExpiredRecords, sweepDraftOrphans } from "../../src/jobs/cleanup";
import { hitEntryLimit, prepareUsage } from "../../src/ocr/quota";
import { OCR_SETTINGS_DEFAULTS } from "../../src/ocr/settings";
import { resetEmulators } from "../helpers";
import { DAY, NOW, clearStorage, ctxAt } from "./fixtures";

beforeEach(async () => {
  await resetEmulators();
  await clearStorage();
});

describe("ocr data cleanup", () => {
  it("an expired draft loses its consent, usage and run docs before the parent", async () => {
    const exp = Timestamp.fromMillis(NOW - DAY);
    await db.doc("drafts/d1").set({ kind: "new", uid: "anon-1", claimId: "c1", status: "open", version: 1, lock: null, expiresAt: exp });
    await db.doc("drafts/d1/ocr/_consent").set({ on: true, noticeVersion: "v", consentGen: 3, lastRequestId: "x", at: exp });
    await db.doc("drafts/d1/ocr/_usage").set({ count: 2 });
    await db.doc(`drafts/d1/ocr/r_${"a".repeat(48)}`).set({ status: "done", runId: "u_1", result: { merchant: "M" } });
    const r = await cleanupExpiredDrafts(ctxAt());
    expect(r).toMatchObject({ deleted: 1, subDocsDeleted: 3 });
    expect((await db.collection("drafts/d1/ocr").get()).size).toBe(0);
    expect((await db.doc("drafts/d1").get()).exists).toBe(false);
  });

  it("orphan ocr docs (parent draft gone) are swept", async () => {
    await db.doc(`drafts/gone/ocr/r_${"b".repeat(48)}`).set({ status: "running" });
    await db.doc("drafts/gone/ocr/_consent").set({ on: false });
    const r = await sweepDraftOrphans();
    expect(r.ocr).toBe(2);
  });

  it("ocrQuota counters expire 40 days after creation", async () => {
    const old = NOW - 41 * DAY;
    await hitEntryLimit("start", "anon-1", "203.0.113.7", old);
    await db.runTransaction(async (tx) => {
      const u = await prepareUsage(tx, { draftId: "dq", uid: "anon-1", ip: "203.0.113.7", nowMs: old, settings: OCR_SETTINGS_DEFAULTS });
      u.commit(tx);
    });
    await hitEntryLimit("status", "anon-2", "203.0.113.8", NOW - 39 * DAY);
    const all = await db.collection("ocrQuota").get();
    expect(all.size).toBe(8); // 2 old entry + 4 old usage + 2 recent entry
    for (const d of all.docs) expect(d.get("expiresAt")).toBeInstanceOf(Timestamp);
    const r = await cleanupExpiredRecords(ctxAt());
    expect(r.ocrQuota).toBe(6);
    const left = await db.collection("ocrQuota").get();
    expect(left.docs.map((d) => d.id).every((id) => id.startsWith("entry_status_"))).toBe(true);
  });
});
