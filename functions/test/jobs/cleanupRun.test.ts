// cleanupJobs steps, deadline, continuation, overlap lease and DST date keys (design.md 7.5, 7.5.1 E).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { setTaskEnqueuer, QUEUE } from "../../src/lib/tasks";
import { CLEANUP_MAX_CONTINUATIONS, CLEANUP_STEPS, cleanupDateRef, runCleanup, type CleanupStep } from "../../src/jobs/cleanupRun";
import { addDays, pacificDate } from "../../src/shared/time";
import { resetEmulators } from "../helpers";
import { tasks, useFakeTasks } from "../tasks";

const step = async (date: string, name: string) => (await db.doc(`jobRuns/cleanup-${date}/steps/${name}`).get()).data() as any;
const dateDoc = async (date: string) => (await cleanupDateRef(date).get()).data() as any;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  await resetEmulators();
  useFakeTasks();
});
afterEach(() => setTaskEnqueuer(null));

describe("cleanupJobs runner (7.5.1 E)", () => {
  it("removes a report only after its 90-day expiry", async () => {
    const nowMs = Date.now();
    const old = db.doc("problemReports/expired-fixture");
    const current = db.doc("problemReports/current-fixture");
    await Promise.all([old.set({ expiresAt: Timestamp.fromMillis(nowMs) }), current.set({ expiresAt: Timestamp.fromMillis(nowMs + 60_000) })]);
    const steps = CLEANUP_STEPS.filter((s) => s.name === "problemReports");
    expect(steps).toHaveLength(1);
    expect((await runCleanup({ steps, nowMs })).status).toBe("done");
    expect((await old.get()).exists).toBe(false);
    expect((await current.get()).exists).toBe(true);
  });

  it("runs every step (incl. the folded-in auth, anonymous and admin-set password steps) and marks the day done once", async () => {
    const r = await runCleanup();
    expect(r.status).toBe("done");
    expect(Object.keys(r.steps).sort()).toEqual(CLEANUP_STEPS.map((s) => s.name).sort());
    expect(Object.keys(r.steps)).toEqual(expect.arrayContaining(["authAccounts", "anonymousUsers", "adminSetPasswords"]));
    for (const s of CLEANUP_STEPS) expect((await step(r.date, s.name)).status).toBe("done");
    expect(await dateDoc(r.date)).toMatchObject({ status: "done", lease: null, job: "cleanupJobs" });
    // A second scheduler run the same date (e.g. a legacy schedule, or a duplicate trigger) does nothing.
    expect((await runCleanup()).status).toBe("already_done");
    expect(tasks).toHaveLength(0);
  });

  it("stops at the deadline, saves the cursor and continues 10 minutes later from it", async () => {
    const seen: (string | null)[] = [];
    const steps: CleanupStep[] = [
      {
        name: "batched",
        async run(b) {
          seen.push(b.cursor);
          const n = Number(b.cursor ?? 0) + 1;
          await sleep(30);
          return { done: n >= 3, cursor: String(n), counts: { processed: 1 } };
        },
      },
      { name: "after", run: async () => ({ done: true, counts: { ok: 1 } }) },
    ];
    const date = pacificDate(new Date());
    const r1 = await runCleanup({ steps, deadlineMs: Date.now() + 20 });
    expect(r1.status).toBe("continued");
    expect(await step(date, "batched")).toMatchObject({ status: "running", cursor: "1", counts: { processed: 1 } });
    expect(await step(date, "after")).toBeUndefined();
    expect(await dateDoc(date)).toMatchObject({ status: "partial", continuations: 1, lease: null });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ queue: QUEUE.cleanup, id: `cleanup-${date}-1`, payload: { date, n: 1 } });
    expect(tasks[0].scheduleTime!.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);

    const r2 = await runCleanup({ steps, date });
    expect(r2.status).toBe("done");
    expect(seen).toEqual([null, "1", "2"]);
    expect(await step(date, "batched")).toMatchObject({ status: "done", cursor: null, counts: { processed: 3 } });
    expect((await dateDoc(date)).status).toBe("done");
  });

  it("a failing step is recorded, the next step still runs, and only the failed one runs again", async () => {
    let calls = 0;
    let bCalls = 0;
    const steps: CleanupStep[] = [
      {
        name: "flaky",
        async run() {
          calls++;
          if (calls === 1) throw new Error("storage unavailable");
          return { done: true };
        },
      },
      { name: "steady", run: async () => (bCalls++, { done: true }) },
    ];
    const date = pacificDate(new Date());
    expect((await runCleanup({ steps })).status).toBe("continued");
    expect(await step(date, "flaky")).toMatchObject({ status: "failed", error: "storage unavailable" });
    expect((await step(date, "steady")).status).toBe("done");
    expect((await runCleanup({ steps, date })).status).toBe("done");
    expect(calls).toBe(2);
    expect(bCalls).toBe(1);
  });

  it("at most 6 continuations a day, then an alert", async () => {
    const steps: CleanupStep[] = [{ name: "never", run: async () => Promise.reject(new Error("always fails")) }];
    const date = pacificDate(new Date());
    for (let i = 1; i <= CLEANUP_MAX_CONTINUATIONS; i++) expect((await runCleanup({ steps, date })).status).toBe("continued");
    expect(tasks.map((t) => t.id)).toEqual(Array.from({ length: 6 }, (_, i) => `cleanup-${date}-${i + 1}`));
    expect((await runCleanup({ steps, date })).status).toBe("incomplete");
    expect(tasks).toHaveLength(6);
    expect((await db.doc(`mailEvents/alert:cleanup_incomplete:${date}`).get()).exists).toBe(true);
    expect((await dateDoc(date)).status).toBe("incomplete");
  });

  it("overlapping runs of the same date: only the lease holder works; an expired lease is taken over", async () => {
    let running = 0;
    let maxRunning = 0;
    let signalEntered!: () => void;
    let releaseFirst!: () => void;
    const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const steps: CleanupStep[] = [
      {
        name: "slow",
        async run() {
          running++;
          maxRunning = Math.max(maxRunning, running);
          signalEntered();
          await gate;
          running--;
          return { done: true };
        },
      },
    ];
    const date = pacificDate(new Date());
    const first = runCleanup({ steps, date });
    await entered;
    try {
      expect((await runCleanup({ steps, date })).status).toBe("busy");
    } finally {
      releaseFirst();
    }
    expect((await first).status).toBe("done");
    expect(maxRunning).toBe(1);

    const d2 = addDays(date, 1);
    await cleanupDateRef(d2).set({ status: "running", lease: { id: "other", expiresAt: Timestamp.fromMillis(Date.now() + 60_000) } });
    expect((await runCleanup({ steps, date: d2 })).status).toBe("busy");
    await cleanupDateRef(d2).update({ "lease.expiresAt": Timestamp.fromMillis(Date.now() - 1) });
    expect((await runCleanup({ steps, date: d2 })).status).toBe("done");
  });

  it("DST: one run per Pacific date even when the wall clock repeats or skips", async () => {
    const steps: CleanupStep[] = [{ name: "noop", run: async () => ({ done: true }) }];
    // 2026-11-01 (fall back): 01:30 PDT and 01:30 PST are the same date; 2027-03-14 (spring forward): 01:30 PST, 03:30 PDT.
    const pairs: [string, string, string][] = [
      ["2026-11-01T08:30:00Z", "2026-11-01T09:30:00Z", "2026-11-01"],
      ["2027-03-14T09:30:00Z", "2027-03-14T10:30:00Z", "2027-03-14"],
    ];
    for (const [a, b, date] of pairs) {
      const r1 = await runCleanup({ steps, nowMs: Date.parse(a) });
      expect(r1).toMatchObject({ status: "done", date });
      expect(await runCleanup({ steps, nowMs: Date.parse(b) })).toMatchObject({ status: "already_done", date });
    }
  });

  it("the first run of a date alerts when the previous date did not finish", async () => {
    const steps: CleanupStep[] = [{ name: "noop", run: async () => ({ done: true }) }];
    const date = pacificDate(new Date());
    const prev = addDays(date, -1);
    await cleanupDateRef(prev).set({ status: "partial", lease: null, startedAt: Timestamp.now() });
    await runCleanup({ steps, date });
    expect((await db.doc(`mailEvents/alert:cleanup_previous_incomplete:${prev}`).get()).exists).toBe(true);
  });
});
