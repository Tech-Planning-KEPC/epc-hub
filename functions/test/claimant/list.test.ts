// listMyClaims (design 8.1 내 청구 목록, 10.3, Q49) and the claim-date backfill.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/claims/routing", async () => (await import("./fakes")).routingModule);
vi.mock("../../src/duplicates/reserve", async () => (await import("./fakes")).reserveModule);
vi.mock("../../src/payments/eligibility", async () => (await import("./fakes")).eligibilityModule);

import { resetEmulators } from "../helpers";
import { db, Timestamp } from "../../src/lib/firebase";
import { verifyToken } from "../../src/lib/links";
import { fake } from "./fakes";
import { H, errReason, req } from "./util";
import { newDraftDoc, draftRef } from "../../src/claimant/drafts";
import type { DraftDoc } from "../../src/claimant/types";
import { backfillClaimDates, LIST_MAX } from "../../src/claimant/list";
import { endedTooLongAgo } from "../../src/claimant/tokens";

const EMAIL = "hong@example.com";
const DAY = 86400_000;

beforeEach(async () => {
  await resetEmulators();
  fake.reset();
});
afterEach(() => vi.restoreAllMocks());

let n = 0;
/** A lookup draft written directly (createDraft's kind param belongs to another package). */
async function lookupDraft(over: Partial<DraftDoc> = {}, uid = "anon-1") {
  const draftId = `d_lookup${String(++n).padStart(8, "0")}`;
  const verifiedAt = Timestamp.fromMillis(Date.now() - 60_000);
  const doc = newDraftDoc("lookup", uid, "", {
    email: EMAIL,
    emailKey: EMAIL,
    emailVerifiedAt: verifiedAt,
    emailVerifiedBy: "code",
    expiresAt: Timestamp.fromMillis(verifiedAt.toMillis() + 30 * 60_000),
    ...over,
  });
  await draftRef(draftId).set(doc);
  return draftId;
}

/** A bare claim doc with what the list reads. */
async function claim(id: string, status: string, submittedMs: number, over: Record<string, unknown> = {}) {
  await db.doc(`claims/${id}`).set({
    claimNo: `2026-${id}`,
    status,
    round: 1,
    linkVersion: 1,
    claimantEmailKey: EMAIL,
    committeeName: "전도위원회",
    departmentName: "새생명전도부",
    totalCents: 1000,
    submittedAt: Timestamp.fromMillis(submittedMs),
    updatedAt: Timestamp.fromMillis(submittedMs),
    closedAt: null,
    ...over,
  });
}

const ids = (xs: { claimId: string }[]) => xs.map((x) => x.claimId);

describe("listMyClaims", () => {
  it("groups todo / active / done, orders each, and returns only the summary fields", async () => {
    const t = Date.now() - 10 * DAY;
    await claim("a1", "dept_review", t + 1);
    await claim("a2", "check_pending", t + 5);
    await claim("t1", "rejected", t + 2, { round: 2 });
    await claim("t2", "check_sent", t + 3);
    await claim("d1", "deposited", t, { closedAt: Timestamp.fromMillis(t + 100) });
    await claim("d2", "cancelled", t + 9, { closedAt: Timestamp.fromMillis(t + 50) });
    await claim("x1", "dept_review", t, { claimantEmailKey: "other@example.com" });
    const draftId = await lookupDraft();
    const r = await H.listMyClaims(req({ draftId }));
    expect(ids(r.groups.todo)).toEqual(["t2", "t1"]);
    expect(ids(r.groups.active)).toEqual(["a2", "a1"]);
    expect(ids(r.groups.done)).toEqual(["d1", "d2"]); // by closedAt, not submittedAt
    expect(r.more).toBe(false);
    const d = (await draftRef(draftId).get()).data()!;
    expect(r.expiresAt).toBe(d.emailVerifiedAt!.toMillis() + 30 * 60_000);
    expect(Object.keys(r.groups.todo[1]).sort()).toEqual(
      ["claimId", "claimNo", "committeeName", "departmentName", "round", "status", "submittedAt", "token", "totalCents"].sort(),
    );
    expect(r.groups.todo[1]).toMatchObject({ claimNo: "2026-t1", round: 2, status: "rejected", submittedAt: t + 2, totalCents: 1000 });
    const p = verifyToken<any>(r.groups.todo[1].token, "view");
    expect(p).toMatchObject({ c: "t1", v: 1, src: "list", exp: Math.floor(r.expiresAt / 1000) });
  });

  it("no claims: empty groups", async () => {
    const r = await H.listMyClaims(req({ draftId: await lookupDraft() }));
    expect(r).toMatchObject({ more: false, groups: { todo: [], active: [], done: [] } });
  });

  it("exactly 50 in the first group with later groups present -> more=true; ties broken by id desc", async () => {
    const t = Date.now() - DAY;
    const w = db.batch();
    for (let i = 0; i < LIST_MAX; i++) {
      const id = `r${String(i).padStart(2, "0")}`;
      w.set(db.doc(`claims/${id}`), { claimNo: id, status: "rejected", round: 1, linkVersion: 1, claimantEmailKey: EMAIL, committeeName: "c", departmentName: "d", totalCents: 1, submittedAt: Timestamp.fromMillis(t), updatedAt: Timestamp.fromMillis(t) });
    }
    await w.commit();
    await claim("zz", "deposited", t, { closedAt: Timestamp.fromMillis(t) });
    const r = await H.listMyClaims(req({ draftId: await lookupDraft() }));
    expect(r.groups.todo).toHaveLength(50);
    expect(r.groups.todo[0].claimId).toBe("r49");
    expect(r.groups.todo[49].claimId).toBe("r00");
    expect(r.groups.active).toEqual([]);
    expect(r.groups.done).toEqual([]);
    expect(r.more).toBe(true);

    // Exactly 50 and nothing else -> more=false.
    await db.doc("claims/zz").delete();
    const r2 = await H.listMyClaims(req({ draftId: await lookupDraft() }));
    expect(r2.groups.todo).toHaveLength(50);
    expect(r2.more).toBe(false);
  });

  it("fills across groups and flags more when the last group overflows", async () => {
    const t = Date.now() - DAY;
    const w = db.batch();
    for (let i = 0; i < 49; i++) {
      w.set(db.doc(`claims/a${String(i).padStart(2, "0")}`), { claimNo: `a${i}`, status: "dept_review", round: 1, linkVersion: 1, claimantEmailKey: EMAIL, committeeName: "c", departmentName: "d", totalCents: 1, submittedAt: Timestamp.fromMillis(t + i), updatedAt: Timestamp.fromMillis(t) });
    }
    await w.commit();
    await claim("d1", "deposited", t, { closedAt: Timestamp.fromMillis(t + 2) });
    await claim("d2", "cancelled", t, { closedAt: Timestamp.fromMillis(t + 1) });
    const r = await H.listMyClaims(req({ draftId: await lookupDraft() }));
    expect(r.groups.active).toHaveLength(49);
    expect(ids(r.groups.done)).toEqual(["d1"]);
    expect(r.more).toBe(true);
  });

  it("180-day boundary on closedAt; same closedAt ties by id desc", async () => {
    const now = Date.now();
    await claim("old", "deposited", now - 400 * DAY, { closedAt: Timestamp.fromMillis(now - 180 * DAY - 60_000) });
    await claim("edge", "deposited", now - 400 * DAY, { closedAt: Timestamp.fromMillis(now - 180 * DAY + 60_000) });
    await claim("s1", "cancelled", now - 9 * DAY, { closedAt: Timestamp.fromMillis(now - DAY) });
    await claim("s2", "deposited", now - 8 * DAY, { closedAt: Timestamp.fromMillis(now - DAY) });
    await claim("noclose", "deposited", now - 8 * DAY); // closedAt missing: not listed until backfilled
    const r = await H.listMyClaims(req({ draftId: await lookupDraft() }));
    expect(ids(r.groups.done)).toEqual(["s2", "s1", "edge"]);
    // The links follow the same boundary (one server function).
    const data = async (id: string) => (await db.doc(`claims/${id}`).get()).data() as any;
    expect(endedTooLongAgo(await data("edge"))).toBe(false);
    expect(endedTooLongAgo(await data("old"))).toBe(true);
  });

  it("rejects before reading claims: unverified, device-verified, >= 30 min, future, wrong kind, not owned", async () => {
    await claim("a1", "dept_review", Date.now());
    const spy = vi.spyOn(db, "collection");
    const now = Date.now();
    const cases: [Partial<DraftDoc>, string][] = [
      [{ emailVerifiedAt: null, emailVerifiedBy: null }, "email_not_verified"],
      [{ emailVerifiedBy: "device" }, "email_not_verified"],
      [{ email: null }, "email_not_verified"],
      [{ emailVerifiedAt: Timestamp.fromMillis(now - 30 * 60_000 - 1000), expiresAt: Timestamp.fromMillis(now + 60_000) }, "lookup_expired"],
      [{ emailVerifiedAt: Timestamp.fromMillis(now + 60_000) }, "lookup_expired"],
      [{ expiresAt: Timestamp.fromMillis(now - 1000) }, "draft_expired"],
      [{ status: "void" }, "draft_replaced"],
    ];
    for (const [over, reason] of cases) expect(await errReason(H.listMyClaims(req({ draftId: await lookupDraft(over) })))).toBe(reason);
    // A write-screen draft (kind new), even verified by code, is not a lookup draft.
    const newId = "d_newkind00000001";
    await draftRef(newId).set(newDraftDoc("new", "anon-1", "c_x", { email: EMAIL, emailKey: EMAIL, emailVerifiedAt: Timestamp.now(), emailVerifiedBy: "code" }));
    expect(await errReason(H.listMyClaims(req({ draftId: newId })))).toBe("draft_wrong_kind");
    expect(await errReason(H.listMyClaims(req({ draftId: await lookupDraft() }, "anon-2")))).toBe("draft_not_owned");
    expect(spy.mock.calls.filter(([c]) => c === "claims")).toEqual([]);
  });

  it("rate limit: 20 per hour per email key (separate per-uid/ip keys)", async () => {
    const draftId = await lookupDraft();
    for (let i = 0; i < 20; i++) await H.listMyClaims(req({ draftId }));
    expect(await errReason(H.listMyClaims(req({ draftId })))).toBe("rate_limited");
    // Same email from another session and IP: still limited by the email key.
    const other = await lookupDraft({}, "anon-2");
    expect(await errReason(H.listMyClaims(req({ draftId: other }, "anon-2", "198.51.100.9")))).toBe("rate_limited");
  });
});

describe("backfillClaimDates", () => {
  it("fills submittedAt from firstSubmittedAt and closedAt from the last status change; idempotent; dry-run writes nothing", async () => {
    const t = Date.now() - 20 * DAY;
    await db.doc("claims/b1").set({ status: "dept_review", firstSubmittedAt: Timestamp.fromMillis(t), updatedAt: Timestamp.fromMillis(t) });
    await db.doc("claims/b2").set({ status: "deposited", submittedAt: Timestamp.fromMillis(t), updatedAt: Timestamp.fromMillis(t + 9 * DAY) });
    await db.collection("claims/b2/events").add({ type: "check_sent", toStatus: "check_sent", at: Timestamp.fromMillis(t + DAY) });
    await db.collection("claims/b2/events").add({ type: "deposited", toStatus: "deposited", at: Timestamp.fromMillis(t + 2 * DAY) });
    await db.collection("claims/b2/events").add({ type: "note", toStatus: null, at: Timestamp.fromMillis(t + 3 * DAY) });
    await db.doc("claims/b3").set({ status: "cancelled", submittedAt: Timestamp.fromMillis(t), cancelled: { by: "claimant", reason: "", at: Timestamp.fromMillis(t + 4 * DAY) }, updatedAt: Timestamp.fromMillis(t + 8 * DAY) });
    await db.doc("claims/b4").set({ status: "cancelled", submittedAt: Timestamp.fromMillis(t), closedAt: Timestamp.fromMillis(t + 5 * DAY), updatedAt: Timestamp.fromMillis(t) });
    await db.doc("claims/b5").set({ status: "dept_review", updatedAt: Timestamp.fromMillis(t) });

    const dry = await backfillClaimDates({ dryRun: true });
    expect(dry).toMatchObject({ scanned: 5, submittedAtFilled: 1, closedAtFilled: 2, noSubmitTime: ["b5"], conflicts: [], dryRun: true });
    expect((await db.doc("claims/b1").get()).get("submittedAt")).toBeUndefined();

    const r = await backfillClaimDates();
    expect(r).toMatchObject({ submittedAtFilled: 1, closedAtFilled: 2, conflicts: [] });
    expect((await db.doc("claims/b1").get()).get("submittedAt").toMillis()).toBe(t);
    expect((await db.doc("claims/b2").get()).get("closedAt").toMillis()).toBe(t + 2 * DAY);
    expect((await db.doc("claims/b3").get()).get("closedAt").toMillis()).toBe(t + 4 * DAY);
    expect((await db.doc("claims/b4").get()).get("closedAt").toMillis()).toBe(t + 5 * DAY);

    const again = await backfillClaimDates();
    expect(again).toMatchObject({ submittedAtFilled: 0, closedAtFilled: 0 });
  });
});
