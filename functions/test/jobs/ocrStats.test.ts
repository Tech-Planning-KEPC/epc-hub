// Auto-read statistics events in the scheduled jobs (design 6.9.7): dailyJobs re-processes events left unprocessed
// for over 10 minutes (trigger failed); cleanupJobs deletes processed events 90 days after processing.
import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { DAILY_TASKS, ocrStatEventsReprocess } from "../../src/jobs/daily";
import { CLEANUP_TASKS, purgeProcessedOcrStatEvents } from "../../src/jobs/cleanup";
import { processOcrStatEvent } from "../../src/ocr/stats";
import { resetEmulators } from "../helpers";
import { DAY, NOW, ctxAt } from "./fixtures";

beforeEach(async () => {
  await resetEmulators();
});

const ev = (createdMs: number, over: Record<string, unknown> = {}) => ({
  month: "2026-12",
  round: 1,
  receipts: 2,
  categories: { off: 0, noResult: 1, unreadable: 0, ok: 1, partial: 0 },
  fields: { totalCents: { suggested: 1, matched: 1 }, receiptDate: { suggested: 1, matched: 0 }, merchant: { suggested: 1, matched: 1 } },
  createdAt: Timestamp.fromMillis(createdMs),
  processed: false,
  processedAt: null,
  ...over,
});

describe("ocr statistics events in jobs", () => {
  it("are wired into dailyJobs (re-process) and cleanupJobs (purge)", () => {
    expect(DAILY_TASKS.some((t) => t.name === "ocrStatEvents")).toBe(true);
    expect(CLEANUP_TASKS.some((t) => t.name === "ocrStatEvents")).toBe(true);
  });

  it("daily: re-processes events unprocessed for over 10 minutes, once; leaves fresh ones to the trigger", async () => {
    await db.doc("ocrStatEvents/old_1").set(ev(NOW - 11 * 60_000));
    await db.doc("ocrStatEvents/fresh_1").set(ev(NOW - 2 * 60_000));
    await db.doc("ocrStatEvents/done_1").set(ev(NOW - DAY, { processed: true, processedAt: Timestamp.fromMillis(NOW - DAY) }));
    const r = await ocrStatEventsReprocess(ctxAt());
    expect(r).toMatchObject({ pending: 2, processed: 1, skipped: 1, failed: 0 });
    expect((await db.doc("ocrStatEvents/old_1").get()).get("processed")).toBe(true);
    expect((await db.doc("ocrStatEvents/fresh_1").get()).get("processed")).toBe(false);
    // A re-run (or a late trigger delivery) adds nothing more.
    await ocrStatEventsReprocess(ctxAt());
    expect(await processOcrStatEvent("old_1")).toBe("already");
    const s = (await db.doc("stats/ocr-2026-12").get()).data()!;
    expect(s.events).toBe(1);
    expect(s.receipts).toBe(2);
    expect(s.fields.receiptDate).toEqual({ suggested: 1, matched: 0 });
  });

  it("cleanup: deletes processed events 90 days after processing; unprocessed ones stay", async () => {
    await db.doc("ocrStatEvents/a_1").set(ev(NOW - 120 * DAY, { processed: true, processedAt: Timestamp.fromMillis(NOW - 91 * DAY) }));
    await db.doc("ocrStatEvents/b_1").set(ev(NOW - 100 * DAY, { processed: true, processedAt: Timestamp.fromMillis(NOW - 89 * DAY) }));
    await db.doc("ocrStatEvents/c_1").set(ev(NOW - 200 * DAY));
    const r = await purgeProcessedOcrStatEvents(ctxAt());
    expect(r.deleted).toBe(1);
    const left = (await db.collection("ocrStatEvents").get()).docs.map((d) => d.id).sort();
    expect(left).toEqual(["b_1", "c_1"]);
  });
});
