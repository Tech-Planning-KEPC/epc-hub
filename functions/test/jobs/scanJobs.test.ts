// Duplicate-scan job creation in the commit and the daily repair of missing jobs (design 6.8).
import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { DAILY_TASKS } from "../../src/jobs/daily";
import { MISSING_SCAN_GRACE_MS, missingScanJobs, queueScanJobInTx } from "../../src/jobs/scanJobs";
import { resetEmulators } from "../helpers";
import { ctxAt, NOW, seedClaim } from "./fixtures";

const pending = (round: number, atMs: number) => ({ duplicateScan: { round, status: "pending", at: Timestamp.fromMillis(atMs) } });

describe("scan jobs", () => {
  beforeEach(async () => {
    await resetEmulators();
  });

  it("queueScanJobInTx writes scanJobs/{claimId}_{round} as part of the transaction", async () => {
    await db.runTransaction(async (tx) => queueScanJobInTx(tx, "A", 2, Timestamp.fromMillis(NOW)));
    expect((await db.doc("scanJobs/A_2").get()).data()).toMatchObject({ kind: "scan", claimId: "A", round: 2, attempts: 0, status: "queued" });
  });

  it("recreates a missing job for a claim pending past the grace period; leaves fresh, existing, stale-round and settled ones", async () => {
    const old = NOW - MISSING_SCAN_GRACE_MS - 60_000;
    await seedClaim("lost", { status: "finance_review", round: 2 });
    await db.doc("claims/lost").update(pending(2, old));
    await seedClaim("fresh", { status: "dept_review" });
    await db.doc("claims/fresh").update(pending(1, NOW - 60_000));
    await seedClaim("hasJob", { status: "dept_review" });
    await db.doc("claims/hasJob").update(pending(1, old));
    await db.doc("scanJobs/hasJob_1").set({ kind: "scan", claimId: "hasJob", round: 1, attempts: 2, status: "running", createdAt: Timestamp.fromMillis(old) });
    await seedClaim("staleRound", { status: "dept_review", round: 3 });
    await db.doc("claims/staleRound").update(pending(2, old));
    await seedClaim("done", { status: "finance_review" });
    await db.doc("claims/done").update({ duplicateScan: { round: 1, status: "done", at: Timestamp.fromMillis(old) } });

    expect(await missingScanJobs(ctxAt())).toEqual({ pending: 4, created: 1, failed: 0 });
    expect((await db.doc("scanJobs/lost_2").get()).data()).toMatchObject({ kind: "scan", claimId: "lost", round: 2, attempts: 0, status: "queued" });
    expect((await db.doc("scanJobs/fresh_1").get()).exists).toBe(false);
    expect((await db.doc("scanJobs/hasJob_1").get()).data()).toMatchObject({ attempts: 2, status: "running" });
    expect((await db.doc("scanJobs/staleRound_2").get()).exists).toBe(false);
    expect((await db.doc("scanJobs/done_1").get()).exists).toBe(false);

    // Idempotent: the job now exists.
    expect(await missingScanJobs(ctxAt())).toEqual({ pending: 4, created: 0, failed: 0 });
  });

  it("is part of the daily task list, before stuckScanJobs", () => {
    const names = DAILY_TASKS.map((t) => t.name);
    expect(names).toContain("missingScanJobs");
    expect(names.indexOf("missingScanJobs")).toBeLessThan(names.indexOf("stuckScanJobs"));
  });
});
