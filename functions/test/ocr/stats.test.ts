// Auto-read statistics aggregation (design 6.9.7): pure counting rules, and the trigger body that marks an event
// processed and adds it to stats/ocr-{submit month} in one transaction (idempotent under duplicate delivery).
import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import {
  countStats,
  parseRunRef,
  processOcrStatEvent,
  recentOcrStats,
  runMatchesSlots,
  statMonthOf,
  type StatReceipt,
} from "../../src/ocr/stats";
import type { OcrRunDoc } from "../../src/ocr/model";
import { fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import { OH } from "./util";

const K = (c: string) => `r_${c.repeat(48)}`;
const run = (over: Partial<OcrRunDoc>): OcrRunDoc =>
  ({
    status: "done",
    runId: "u_x",
    slots: [{ slotId: "s1", path: "uploads/u/d/s1", generation: "11" }],
    outcome: "ok",
    result: { totalCents: 1234, receiptDate: "2026-11-02", merchant: "Ranch 99" },
    ...over,
  }) as OcrRunDoc;
const rc = (ref: string | null, over: Partial<StatReceipt> = {}): StatReceipt => ({
  runRef: parseRunRef(ref),
  slots: [{ slotId: "s1", path: "uploads/u/d/s1", generation: "11" }],
  submitted: { totalCents: 1234, receiptDate: "2026-11-02", merchant: "Ranch 99" },
  ...over,
});

describe("counting rules (pure)", () => {
  it("parses only server-format run keys", () => {
    expect(parseRunRef(undefined)).toEqual({ kind: "none" });
    expect(parseRunRef("")).toEqual({ kind: "none" });
    expect(parseRunRef(K("a"))).toEqual({ kind: "ok", ref: K("a") });
    expect(parseRunRef("r_" + "A".repeat(48)).kind).toBe("invalid");
    expect(parseRunRef("../x").kind).toBe("invalid");
    expect(parseRunRef(42).kind).toBe("invalid");
  });

  it("slot set and generations must be exactly the receipt's submitted new slots", () => {
    const r = run({});
    expect(runMatchesSlots(r, rc(null).slots)).toBe(true);
    expect(runMatchesSlots(r, [{ slotId: "s1", path: "uploads/u/d/s1", generation: "12" }])).toBe(false);
    expect(runMatchesSlots(r, [{ slotId: "s1", path: "uploads/u/OTHER/s1", generation: "11" }])).toBe(false);
    expect(runMatchesSlots(r, [...rc(null).slots, { slotId: "s2", path: "uploads/u/d/s2", generation: "1" }])).toBe(false);
    expect(runMatchesSlots(r, [])).toBe(false);
    // Order of photos does not matter.
    const two = run({ slots: [{ slotId: "s2", path: "p2", generation: "2" }, { slotId: "s1", path: "p1", generation: "1" }] });
    expect(runMatchesSlots(two, [{ slotId: "s1", path: "p1", generation: "1" }, { slotId: "s2", path: "p2", generation: "2" }])).toBe(true);
  });

  it("categories and per-field denominators", () => {
    const runs = new Map<string, OcrRunDoc | undefined>([
      [K("a"), run({})],
      [K("b"), run({ outcome: "partial", result: { totalCents: 999, receiptDate: null, merchant: "RANCH 99 #12" } })],
      [K("c"), run({ outcome: "unreadable", result: { totalCents: null, receiptDate: null, merchant: null } })],
      [K("d"), run({ status: "running", outcome: null, result: null })],
      [K("e"), run({ status: "failed" })],
    ]);
    const c = countStats(
      [
        rc(K("a")),
        rc(K("b"), { submitted: { totalCents: 1234, receiptDate: "2026-11-02", merchant: "Ranch 99" } }),
        rc(K("c")),
        rc(K("d")),
        rc(K("e")),
        rc(K("f")), // missing doc
        rc("bad"),
        rc(null),
        rc(K("a"), { submitted: { totalCents: 1234, receiptDate: "2026-11-02", merchant: null } }), // [상호 없음]
      ],
      runs,
      false,
    );
    expect(c.receipts).toBe(9);
    expect(c.categories).toEqual({ off: 1, noResult: 4, unreadable: 1, ok: 2, partial: 1 });
    expect(c.fields.totalCents).toEqual({ suggested: 3, matched: 2 });
    expect(c.fields.receiptDate).toEqual({ suggested: 2, matched: 2 });
    // "RANCH 99 #12" equals "Ranch 99" after the 6.8 normalisation; a [상호 없음] submission never matches.
    expect(c.fields.merchant).toEqual({ suggested: 3, matched: 2 });
    expect(countStats([rc(null)], new Map(), true).categories.noResult).toBe(1);
  });

  it("submit month is the Pacific month (UTC month boundary differs)", () => {
    expect(statMonthOf(Date.parse("2026-12-01T07:30:00Z"))).toBe("2026-11"); // 23:30 PST on Nov 30
    expect(statMonthOf(Date.parse("2026-12-01T08:30:00Z"))).toBe("2026-12");
    expect(statMonthOf(Date.parse("2027-01-01T07:59:59Z"))).toBe("2026-12");
  });
});

describe("processOcrStatEvent (trigger body)", () => {
  beforeEach(async () => {
    await resetEmulators();
  });

  const event = (month: string, over: Record<string, unknown> = {}) => ({
    month,
    round: 1,
    receipts: 3,
    categories: { off: 1, noResult: 0, unreadable: 0, ok: 1, partial: 1 },
    fields: { totalCents: { suggested: 2, matched: 1 }, receiptDate: { suggested: 2, matched: 2 }, merchant: { suggested: 1, matched: 0 } },
    createdAt: Timestamp.now(),
    processed: false,
    processedAt: null,
    ...over,
  });

  it("adds the counts once and marks the event processed; duplicate deliveries add nothing", async () => {
    await db.doc("ocrStatEvents/c1_1").set(event("2026-11"));
    await db.doc("ocrStatEvents/c2_1").set(event("2026-11", { receipts: 1, categories: { off: 0, noResult: 0, unreadable: 0, ok: 1, partial: 0 } }));
    const rs = await Promise.all([processOcrStatEvent("c1_1"), processOcrStatEvent("c1_1"), processOcrStatEvent("c1_1")]);
    expect(rs.filter((r) => r === "processed")).toHaveLength(1);
    expect(await processOcrStatEvent("c1_1")).toBe("already");
    expect(await processOcrStatEvent("c2_1")).toBe("processed");
    expect(await processOcrStatEvent("nope_1")).toBe("missing");
    const s = (await db.doc("stats/ocr-2026-11").get()).data()!;
    expect(s).toMatchObject({
      month: "2026-11",
      events: 2,
      receipts: 4,
      categories: { off: 1, noResult: 0, unreadable: 0, ok: 2, partial: 1 },
      fields: { totalCents: { suggested: 4, matched: 2 }, receiptDate: { suggested: 4, matched: 4 }, merchant: { suggested: 2, matched: 0 } },
    });
    const ev = (await db.doc("ocrStatEvents/c1_1").get()).data()!;
    expect(ev.processed).toBe(true);
    expect(ev.processedAt).toBeInstanceOf(Timestamp);
  });

  it("goes to the SUBMIT month even when processed in a later month (and after the draft is gone)", async () => {
    await db.doc("ocrStatEvents/c9_2").set(event("2026-10"));
    await processOcrStatEvent("c9_2");
    expect((await db.doc("stats/ocr-2026-10").get()).get("receipts")).toBe(3);
    expect((await db.doc(`stats/ocr-${statMonthOf(Date.now())}`).get()).exists).toBe(statMonthOf(Date.now()) === "2026-10");
  });

  it("recentOcrStats lists the last months newest first, across a year boundary, zero when missing", async () => {
    await db.doc("ocrStatEvents/a_1").set(event("2026-12"));
    await processOcrStatEvent("a_1");
    const list = await recentOcrStats(Date.parse("2027-02-10T12:00:00Z"), 4);
    expect(list.map((m) => m.month)).toEqual(["2027-02", "2027-01", "2026-12", "2026-11"]);
    expect(list[2].fields.totalCents).toEqual({ suggested: 2, matched: 1 });
    expect(list[0].receipts).toBe(0);
  });
});

describe("admin view (제출값 일치율)", () => {
  beforeEach(async () => {
    await resetEmulators();
  });

  it("adminGetOcrSettings returns recent months' counts (admin only)", async () => {
    const month = statMonthOf(Date.now());
    await db.doc(`stats/ocr-${month}`).set({
      month,
      receipts: 5,
      categories: { off: 1, noResult: 1, unreadable: 0, ok: 2, partial: 1 },
      fields: { totalCents: { suggested: 3, matched: 2 }, receiptDate: { suggested: 3, matched: 3 }, merchant: { suggested: 2, matched: 1 } },
    });
    const uid = await seedActiveAccount("admin", "admin", null);
    const v: any = await OH.adminGetOcrSettings(fakeRequest({}, staffToken(uid, { totp: true })));
    expect(v.matchStats[0]).toMatchObject({ month, receipts: 5, fields: { totalCents: { suggested: 3, matched: 2 } } });
    expect(v.matchStats).toHaveLength(6);
    const fin = await seedActiveAccount("finance", "finance", null);
    await expect(OH.adminGetOcrSettings(fakeRequest({}, staffToken(fin)))).rejects.toBeTruthy();
  });
});
