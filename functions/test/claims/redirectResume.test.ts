// 1.20 redirect moves/returns with resume intents, and the 끝나는 날 boundary (design.md 7.5, 7.5.1 A/D, 9.14.10 F).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/duplicates/reserve", () => ({
  checkFinanceApprovable: vi.fn(async () => ({ ok: true })),
  prepareReservations: vi.fn(),
  prepareRelease: vi.fn(),
  enqueueDuplicateScan: vi.fn(),
}));

import { db, Timestamp } from "../../src/lib/firebase";
import {
  expireRedirects,
  processRedirectMove,
  processRedirectReturn,
  redirectInEffect,
  resumeStalledRedirectMoves,
  runRedirectIntent,
  setLeaderRedirectDef,
  STALLED_MOVE_MS,
} from "../../src/claims/redirect";
import { setTaskEnqueuer, taskIdFor, QUEUE } from "../../src/lib/tasks";
import { addDays, pacificDate, pacificMidnightMs, pacificWallClockMs, redirectEndsAtMs } from "../../src/shared/time";
import { resetEmulators } from "../helpers";
import { tasks, useFakeTasks } from "../tasks";
import { as, getClaim, makeClaim, mailEventsOf, seedOrg } from "./fixtures";

const setRedirect = setLeaderRedirectDef.handler;
const today = () => pacificDate(new Date());
const doc = async (path: string) => (await db.doc(path).get()).data() as any;

let u: Awaited<ReturnType<typeof seedOrg>>;
beforeEach(async () => {
  await resetEmulators();
  u = await seedOrg();
  useFakeTasks();
});
afterEach(() => setTaskEnqueuer(null));

const delegate = (extra: Record<string, unknown> = {}) =>
  setRedirect(as(u.evChair, { deptCode: "10.2", toDeptCode: "10.3", reason: "부장 출장 중", ...extra }));
const release = (returnMoved = true) => setRedirect(as(u.evChair, { deptCode: "10.2", toDeptCode: null, reason: "", returnMoved }));

async function threeWaiting() {
  const ids = [await makeClaim("10.2"), await makeClaim("10.2"), await makeClaim("10.2")];
  return ids.sort();
}

describe("redirect move intents (7.5.1 A/D)", () => {
  it("the move op carries a safety-net intent written with it and enqueued after the commit", async () => {
    const res = await delegate();
    const m = await doc(`redirectMoves/${res.moveId}`);
    expect(m.intent).toMatchObject({ kind: "redirect_resume", gen: 1 });
    expect(m.intent.runAt.toMillis() - Date.now()).toBeGreaterThan(4 * 60_000);
    const [t] = tasks;
    expect(t).toMatchObject({ queue: QUEUE.redirect, id: taskIdFor(res.moveId!, "redirect_resume", 1) });
    expect(t.payload).toMatchObject({ path: `redirectMoves/${res.moveId}`, gen: 1, redirectVersion: m.redirectVersion });
    expect(t.docIntentGenAtEnqueue).toBe(1);
    // The trigger finishes the move: the intent is cleared and the task, when it fires, does nothing.
    await processRedirectMove(res.moveId!);
    expect((await doc(`redirectMoves/${res.moveId}`)).intent).toBeNull();
    expect(await runRedirectIntent(t.payload as any, Date.now() + 10 * 60_000)).toBe("stale");
  });

  it("resumes after an interruption from the saved cursor (5-minute intent, stale gen no-op)", async () => {
    const ids = await threeWaiting();
    const res = await delegate();
    tasks.length = 0;
    const first = await processRedirectMove(res.moveId!, { maxClaims: 1 });
    expect(first).toEqual({ moved: 1, status: "interrupted" });
    const m = await doc(`redirectMoves/${res.moveId}`);
    expect(m).toMatchObject({ status: "running", moved: 1, cursor: ids[0], intentGen: 2 });
    expect(m.intent).toMatchObject({ kind: "redirect_resume", gen: 2 });
    const [t] = tasks;
    expect(t.id).toBe(taskIdFor(res.moveId!, "redirect_resume", 2));
    expect(t.scheduleTime!.getTime() - Date.now()).toBeGreaterThan(4 * 60_000);
    // The creation-time task (gen 1) arriving now is stale; the resume task fired early leaves the intent.
    expect(await runRedirectIntent({ path: `redirectMoves/${res.moveId}`, kind: "redirect_resume", gen: 1, redirectVersion: m.redirectVersion })).toBe("stale");
    expect(await runRedirectIntent(t.payload as any)).toBe("early");
    expect(await runRedirectIntent({ ...(t.payload as any), redirectVersion: 99 }, Date.now() + 6 * 60_000)).toBe("stale");
    expect(await runRedirectIntent(t.payload as any, Date.now() + 6 * 60_000)).toBe("done");
    for (const id of ids) expect((await getClaim(id)).assignee).toMatchObject({ accountId: "literature", via: "redirect" });
    const done = await doc(`redirectMoves/${res.moveId}`);
    expect(done).toMatchObject({ status: "done", moved: 3, intent: null });
    expect(await mailEventsOf("approval_request").then((l) => l.filter((e) => e.to[0].accountId === "literature").length)).toBe(3);
  });

  it("race with a release: the interrupted move stops (superseded); the return brings the moved claim back", async () => {
    const ids = await threeWaiting();
    const res = await delegate();
    await processRedirectMove(res.moveId!, { maxClaims: 1 });
    const rel = await release(true);
    expect(rel.returnId).toBeTruthy();
    // The release's return op also carries its own resume intent.
    expect((await doc(`redirectReturns/${rel.returnId}`)).intent).toMatchObject({ kind: "redirect_resume", gen: 1 });
    const t = tasks.find((x) => x.payload.path === `redirectMoves/${res.moveId}` && x.payload.gen === 2)!;
    expect(await runRedirectIntent(t.payload as any, Date.now() + 6 * 60_000)).toBe("superseded");
    expect((await processRedirectReturn(rel.returnId!)).returned).toBe(1);
    for (const id of ids) expect((await getClaim(id)).assignee.accountId).toBe("training-support");
    expect((await doc(`redirectMoves/${res.moveId}`)).status).toBe("superseded");
  });

  it("race with a new delegation: the old move stops, the new one moves the rest on its own terms", async () => {
    const ids = await threeWaiting();
    const res = await delegate();
    await processRedirectMove(res.moveId!, { maxClaims: 1 });
    const res2 = await delegate({ reason: "출장 연장 중" });
    expect(res2.moveId).not.toBe(res.moveId);
    expect((await processRedirectMove(res.moveId!)).status).toBe("superseded");
    expect(await processRedirectMove(res2.moveId!)).toEqual({ moved: 2, status: "done" });
    const versions = await Promise.all(ids.map(async (id) => (await getClaim(id)).assignee.redirectedFrom.redirectVersion));
    expect(versions.sort()).toEqual([1, 2, 2]);
  });

  it("the nightly / 30-minute resume picks up an op whose task never ran (same driver, same cursor)", async () => {
    const ids = await threeWaiting();
    const res = await delegate();
    await processRedirectMove(res.moveId!, { maxClaims: 2 });
    const r = await resumeStalledRedirectMoves(Date.now() + STALLED_MOVE_MS + 1000);
    expect(r.resumed).toEqual([res.moveId]);
    expect((await doc(`redirectMoves/${res.moveId}`))).toMatchObject({ status: "done", moved: 3 });
    for (const id of ids) expect((await getClaim(id)).assignee.accountId).toBe("literature");
  });
});

describe("끝나는 날 boundary: now >= endsAt is expired (7.5.1 D, 9.14.10 F)", () => {
  it("endsAt is 00:00 PT after the last delegated day, including DST change days", () => {
    // Standard and daylight time, and the days around both 2027 DST changes.
    expect(new Date(redirectEndsAtMs("2027-01-10")!).toISOString()).toBe("2027-01-11T08:00:00.000Z");
    expect(new Date(redirectEndsAtMs("2027-07-10")!).toISOString()).toBe("2027-07-11T07:00:00.000Z");
    expect(new Date(redirectEndsAtMs("2027-03-13")!).toISOString()).toBe("2027-03-14T08:00:00.000Z"); // PST midnight
    expect(new Date(redirectEndsAtMs("2027-03-14")!).toISOString()).toBe("2027-03-15T07:00:00.000Z"); // PDT midnight
    expect(new Date(redirectEndsAtMs("2027-11-06")!).toISOString()).toBe("2027-11-07T07:00:00.000Z"); // PDT midnight
    expect(new Date(redirectEndsAtMs("2027-11-07")!).toISOString()).toBe("2027-11-08T08:00:00.000Z"); // PST midnight
    for (const endsOn of ["2027-03-13", "2027-11-06", "2027-07-10"]) {
      const end = redirectEndsAtMs(endsOn)!;
      const r = { toId: "x", endsOn, endsAt: Timestamp.fromMillis(end) } as any;
      expect(redirectInEffect(r, end - 1)).toBe(true);
      expect(redirectInEffect(r, end)).toBe(false);
    }
    // 08:00 PT of the expiry day (release mail time) on both DST change days.
    expect(new Date(pacificWallClockMs("2027-03-14", 8)).toISOString()).toBe("2027-03-14T15:00:00.000Z");
    expect(new Date(pacificWallClockMs("2027-11-07", 8)).toISOString()).toBe("2027-11-07T16:00:00.000Z");
  });

  it("expireRedirects at exactly endsAt releases (with return); one ms before it does not; mails wait until 08:00 PT", async () => {
    const endsOn = addDays(today(), 1);
    const waiting = await makeClaim("10.2");
    const res = await delegate({ endsOn });
    await processRedirectMove(res.moveId!);
    expect((await getClaim(waiting)).assignee.accountId).toBe("literature");
    const endsAt = (await doc("departments/10.2")).redirect.endsAt.toMillis();
    expect(endsAt).toBe(pacificMidnightMs(addDays(endsOn, 1)));

    expect((await expireRedirects(endsAt - 1)).expired).toEqual([]);
    expect((await expireRedirects(endsAt)).expired).toEqual(["10.2"]);
    expect((await doc("departments/10.2")).redirect).toBeNull();
    // Return always on: the moved claim is back with the original leader.
    expect((await getClaim(waiting)).assignee.accountId).toBe("training-support");
    const notice = (await mailEventsOf("redirect_changed")).find((e) => e.data.action === "expired")!;
    expect(notice.notBefore.toMillis()).toBe(pacificWallClockMs(pacificDate(new Date(endsAt)), 8));
  });
});
