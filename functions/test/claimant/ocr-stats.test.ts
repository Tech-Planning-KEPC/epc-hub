// Submit-time auto-read statistics (design 6.9.7 제출값 일치 집계, 14장 집계 rows): compared inside the submit
// transaction, counts only, never blocking the submit, never part of the submission key, dropped by the recovery.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/claims/routing", async () => (await import("./fakes")).routingModule);
vi.mock("../../src/duplicates/reserve", async () => (await import("./fakes")).reserveModule);
vi.mock("../../src/payments/eligibility", async () => (await import("./fakes")).eligibilityModule);

// prepareOcrStats can be told to fail (a technical error of the optional statistics part).
const statsCtl = vi.hoisted(() => ({ failNext: 0 }));
vi.mock("../../src/ocr/stats", async (orig) => {
  const m: any = await orig();
  return {
    ...m,
    prepareOcrStats: async (...a: any[]) => {
      if (statsCtl.failNext > 0) {
        statsCtl.failNext--;
        throw new m.OcrStatFailure(Object.assign(new Error("14 UNAVAILABLE"), { code: 14 }));
      }
      return m.prepareOcrStats(...a);
    },
  };
});

import { randomBytes } from "node:crypto";
import { resetEmulators } from "../helpers";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { expIn, signToken } from "../../src/lib/links";
import { validateForm } from "../../src/claimant/form";
import { submissionSignatures } from "../../src/claimant/decisions";
import { isTechnicalError } from "../../src/claimant/recovery";
import { OcrStatFailure, statMonthOf } from "../../src/ocr/stats";
import { fake } from "./fakes";
import { H, form, jpeg, latestCode, receipt, req, seedOrg, upload, verifiedDraft } from "./util";

beforeEach(async () => {
  await resetEmulators();
  fake.reset();
  statsCtl.failNext = 0;
  await bucket().deleteFiles({ force: true }).catch(() => undefined);
  await seedOrg();
});
afterEach(() => vi.restoreAllMocks());

const key48 = () => `r_${randomBytes(24).toString("hex")}`;

async function pinsOf(draftId: string, slotIds: string[]) {
  return Promise.all(
    slotIds.map(async (slotId) => {
      const s = (await db.doc(`drafts/${draftId}/slots/${slotId}`).get()).data()!;
      const [meta] = await bucket().file(s.path).getMetadata();
      return { slotId, path: s.path as string, generation: String(meta.generation) };
    }),
  );
}

/** A run doc under drafts/{draftId}/ocr pinned to the slots' real upload generations (or overridden). */
async function seedRun(
  draftId: string,
  slotIds: string[],
  over: { status?: string; outcome?: string; result?: Record<string, unknown> | null; generation?: string; underDraft?: string } = {},
) {
  const key = key48();
  const slots = (await pinsOf(draftId, slotIds)).map((p) => (over.generation ? { ...p, generation: over.generation } : p));
  const status = over.status ?? "done";
  await db.doc(`drafts/${over.underDraft ?? draftId}/ocr/${key}`).set({
    status,
    runId: "u_abcdefgh12",
    leaseUntil: Timestamp.fromMillis(Date.now() + 60_000),
    slotSetKey: "x",
    specHash: "y",
    slots,
    settingsGen: 1,
    consentGen: 1,
    modelId: "gemini-3.1-flash-lite",
    retryCount: 0,
    retries: [],
    startedAt: Timestamp.now(),
    outcome: status === "done" ? (over.outcome ?? "ok") : null,
    result: status === "done" ? (over.result === undefined ? { totalCents: 12000, receiptDate: "2026-11-15", merchant: "Costco" } : over.result) : null,
  });
  return key;
}

/** The auto-read feature switched on (settings/ocr.enabled). "off" (켜지 않음) means the feature was off at submit (1.14). */
const featureOn = (on = true) => db.doc("settings/ocr").set({ enabled: on }, { merge: true });

async function events() {
  const snap = await db.collection("ocrStatEvents").get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
}

describe("submit statistics (6.9.7)", () => {
  it("compares read values with submitted values per field; counts only, no values or run keys", async () => {
    const { draftId } = await verifiedDraft("anon-1", "stat@example.com");
    await featureOn();
    const a = await upload("anon-1", draftId, await jpeg(1));
    const b = await upload("anon-1", draftId, await jpeg(2));
    const c = await upload("anon-1", draftId, await jpeg(3));
    const runA = await seedRun(draftId, [a]); // all three match
    const runB = await seedRun(draftId, [b], { result: { totalCents: 999, receiptDate: "2026-11-15", merchant: "  costco " } });
    const runC = await seedRun(draftId, [c], { outcome: "partial", result: { totalCents: null, receiptDate: "2026-11-01", merchant: null } });
    const res: any = await H.submitClaim(
      req({
        draftId,
        form: form([
          { ...receipt("r1", [{ slotId: a }]), runRef: runA },
          { ...receipt("r2", [{ slotId: b }]), runRef: runB },
          { ...receipt("r3", [{ slotId: c }]), runRef: runC },
        ]),
      }),
    );
    expect(res.ok).toBe(true);
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0].id).toBe(`${res.claimId}_1`);
    expect(ev[0]).toMatchObject({
      month: statMonthOf(Date.now()),
      round: 1,
      receipts: 3,
      processed: false,
      categories: { off: 0, noResult: 0, unreadable: 0, ok: 2, partial: 1 },
      fields: {
        totalCents: { suggested: 2, matched: 1 },
        receiptDate: { suggested: 3, matched: 2 },
        // "  costco " is the same merchant after normalisation; null merchant is not in the denominator.
        merchant: { suggested: 2, matched: 2 },
      },
    });
    // Leave out the timestamp: its nanoseconds can contain "12000" by chance.
    const { createdAt: _createdAt, ...rest } = ev[0] as Record<string, unknown>;
    const raw = JSON.stringify(rest);
    for (const k of [runA, runB, runC, "Costco", "12000", draftId]) expect(raw).not.toContain(k);
  });

  it("other draft, other generation, running, missing and malformed runRefs are 'no result' and never block", async () => {
    const other = await verifiedDraft("anon-2", "other@example.com");
    const otherSlot = await upload("anon-2", other.draftId, await jpeg(9));
    const foreign = await seedRun(other.draftId, [otherSlot]);

    const { draftId } = await verifiedDraft("anon-1", "stat2@example.com");
    const ids = await Promise.all([10, 11, 12, 13, 14, 15].map(async (n) => upload("anon-1", draftId, await jpeg(n))));
    const wrongGen = await seedRun(draftId, [ids[1]], { generation: "12345" });
    const running = await seedRun(draftId, [ids[2]], { status: "running" });
    // A done run of the right draft but read for another slot set (ids[3] + ids[4]) used on a card with only ids[3].
    const otherSet = await seedRun(draftId, [ids[3], ids[4]]);
    const res: any = await H.submitClaim(
      req({
        draftId,
        form: form([
          { ...receipt("r1", [{ slotId: ids[0] }]), runRef: foreign },
          { ...receipt("r2", [{ slotId: ids[1] }], { receiptDate: "2026-11-02" }), runRef: wrongGen },
          { ...receipt("r3", [{ slotId: ids[2] }], { receiptDate: "2026-11-03" }), runRef: running },
          { ...receipt("r4", [{ slotId: ids[3] }], { receiptDate: "2026-11-04" }), runRef: otherSet },
          { ...receipt("r5", [{ slotId: ids[4] }], { receiptDate: "2026-11-05" }), runRef: key48() }, // no such run
          { ...receipt("r6", [{ slotId: ids[5] }], { receiptDate: "2026-11-06" }), runRef: "r_../../etc" }, // malformed
        ]),
      }),
    );
    expect(res.ok).toBe(true);
    const [ev] = await events();
    expect(ev.categories).toEqual({ off: 0, noResult: 6, unreadable: 0, ok: 0, partial: 0 });
    expect(ev.fields.totalCents).toEqual({ suggested: 0, matched: 0 });
  });

  it("no runRef: 'off' when the feature was disabled at submit, 'no result' when it was on; unreadable counted", async () => {
    const { draftId } = await verifiedDraft("anon-1", "off@example.com");
    // An old explicit-mode consent record does not make it "no result" while the feature is disabled.
    await db.doc(`drafts/${draftId}/ocr/_consent`).set({ on: true, noticeVersion: "ocr-notice-v1", consentGen: 1, lastRequestId: "c_12345678", at: Timestamp.now() });
    const a = await upload("anon-1", draftId, await jpeg(20));
    const res: any = await H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId: a }])]) }));
    expect(res.ok).toBe(true);
    expect((await events())[0].categories.off).toBe(1);

    // A per-draft consent record no longer matters: only the feature switch at submit does.
    const d2 = await verifiedDraft("anon-3", "on@example.com");
    await featureOn();
    const x = await upload("anon-3", d2.draftId, await jpeg(21));
    const y = await upload("anon-3", d2.draftId, await jpeg(22));
    const unread = await seedRun(d2.draftId, [y], { outcome: "unreadable", result: { totalCents: null, receiptDate: null, merchant: null } });
    const r2: any = await H.submitClaim(
      req({ draftId: d2.draftId, form: form([receipt("r1", [{ slotId: x }], { receiptDate: "2026-11-08" }), { ...receipt("r2", [{ slotId: y }], { receiptDate: "2026-11-09" }), runRef: unread }]) }, "anon-3"),
    );
    expect(r2.ok).toBe(true);
    const ev = (await events()).find((e) => e.id === `${r2.claimId}_1`)!;
    expect(ev.categories).toMatchObject({ off: 0, noResult: 1, unreadable: 1 });
    expect(ev.fields.receiptDate.suggested).toBe(0);
  });

  it("runRef is not part of the submission key; the same key re-called adds no second event", async () => {
    const input = form([{ ...receipt("r1", [{ slotId: "s_abcdefgh12" }]), runRef: key48() }]);
    const other = form([{ ...receipt("r1", [{ slotId: "s_abcdefgh12" }]), runRef: key48() }]);
    const none = form([receipt("r1", [{ slotId: "s_abcdefgh12" }])]);
    const facts = [{ ref: "s:s_abcdefgh12", sha: "h", generation: "1" }];
    const k = (f: typeof input) => submissionSignatures("d1", 1, validateForm(f, "2026-11-30"), facts);
    expect(k(input)).toEqual(k(other));
    expect(k(input)).toEqual(k(none));

    const { draftId } = await verifiedDraft("anon-1", "again@example.com");
    const a = await upload("anon-1", draftId, await jpeg(30));
    const run = await seedRun(draftId, [a]);
    const body = { draftId, form: form([{ ...receipt("r1", [{ slotId: a }]), runRef: run }]) };
    const r1: any = await H.submitClaim(req(body));
    const r2: any = await H.submitClaim(req({ ...body, form: form([{ ...receipt("r1", [{ slotId: a }]), runRef: key48() }]) }));
    expect(r2.claimId).toBe(r1.claimId);
    expect(await events()).toHaveLength(1);
    expect((await events())[0].categories.ok).toBe(1);
  });

  it("a rejected submission writes no event (only successful submits create one)", async () => {
    const first = await verifiedDraft("anon-1", "dup1@example.com");
    const img = await jpeg(40);
    const s1 = await upload("anon-1", first.draftId, img);
    expect(((await H.submitClaim(req({ draftId: first.draftId, form: form([receipt("r1", [{ slotId: s1 }])]) }))) as any).ok).toBe(true);
    const second = await verifiedDraft("anon-2", "dup2@example.com");
    const s2 = await upload("anon-2", second.draftId, img); // same bytes -> same_file conflict in the fake reserve
    const run = await seedRun(second.draftId, [s2]);
    const r: any = await H.submitClaim(req({ draftId: second.draftId, form: form([{ ...receipt("r1", [{ slotId: s2 }]), runRef: run }]) }, "anon-2"));
    expect(r.ok).toBe(false);
    expect(await events()).toHaveLength(1);
  });
});

describe("statistics never block the submit (6.9.7 복구 순서)", () => {
  it("a statistics read failure is technical: the recovery commits the claim without the event", async () => {
    expect(isTechnicalError(new OcrStatFailure(new Error("x")))).toBe(true);
    const { draftId } = await verifiedDraft("anon-1", "rec@example.com");
    await featureOn();
    const a = await upload("anon-1", draftId, await jpeg(50));
    const run = await seedRun(draftId, [a]);
    statsCtl.failNext = 1;
    const res: any = await H.submitClaim(req({ draftId, form: form([{ ...receipt("r1", [{ slotId: a }]), runRef: run }]) }));
    expect(res.ok).toBe(true);
    expect((await db.doc(`claims/${res.claimId}`).get()).exists).toBe(true);
    expect(await events()).toHaveLength(0);
    // The own-claim comparison (the other optional part) was dropped in the same recovery commit.
    expect((await db.doc(`claims/${res.claimId}`).get()).get("ownDupCheck.status")).toBe("unchecked");
    expect((await db.doc(`drafts/${draftId}`).get()).get("status")).toBe("submitted");
  });

  it("resubmit: the new round's event counts only the new photos; a mixed card compares only the new slots", async () => {
    // Round 1
    const { draftId } = await verifiedDraft("anon-1", "hong@example.com");
    const a = await upload("anon-1", draftId, await jpeg(60));
    const r1: any = await H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId: a }])]) }));
    const claimId = r1.claimId as string;
    await db.doc(`claims/${claimId}`).update({
      status: "rejected",
      assignee: null,
      currentAssigneeIds: [],
      approvals: { dept: null, chair: null, finance: null },
      rejection: { stage: "dept", accountId: "new-life-evangelism", authUid: "u1", holderRound: 1, holderName: "김부장", reason: "흐림", at: Timestamp.now() },
    });
    const fileA = (await db.doc(`claims/${claimId}`).get()).get("entries")[0].fileIds[0];
    // Revision draft with one new photo on the same card (existing + new).
    const s = await H.startClaimRevision(req({ token: signToken({ p: "edit", c: claimId, v: 1, r: 1, exp: expIn(100) }) }, "anon-2"));
    await H.sendClaimantEmailCode(req({ draftId: s.draftId }, "anon-2"));
    await H.verifyClaimantEmail(req({ draftId: s.draftId, code: await latestCode("hong@example.com") }, "anon-2"));
    await featureOn();
    const n = await upload("anon-2", s.draftId, await jpeg(61));
    const run = await seedRun(s.draftId, [n], { result: { totalCents: 12000, receiptDate: "2026-11-15", merchant: "Costco" } });
    const r2: any = await H.resubmitClaim(
      req({ draftId: s.draftId, form: form([{ ...receipt("r1", [{ fileId: fileA }, { slotId: n }]), runRef: run }]) }, "anon-2"),
    );
    expect(r2).toMatchObject({ ok: true, round: 2 });
    const ev = (await events()).find((e) => e.id === `${claimId}_2`)!;
    expect(ev.round).toBe(2);
    expect(ev.categories.ok).toBe(1);
    expect(ev.fields.totalCents).toEqual({ suggested: 1, matched: 1 });
  });
});
