// 30/83/90-day timeline of rejected claims (design 6.6 취소와 방치, 6.7 취소 복구 뒤 기한, 7.4).
import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { autoCancelClaim, processRejectedClaims, rejectMailKey } from "../../src/jobs/rejected";
import { mailEventIdOf } from "../../src/jobs/mail";
import { resetEmulators } from "../helpers";
import { ago, ctxAt, DAY, mailEvents, NOW, seedClaim, seedReservations } from "./fixtures";

const claim = async (id: string) => (await db.doc(`claims/${id}`).get()).data() as any;

describe("rejected claims timeline", () => {
  beforeEach(resetEmulators);

  it("sends the 30-day reminder and 83-day warning once each, by Pacific days, and re-runs send nothing", async () => {
    await seedClaim("c29", { rejectedDaysAgo: 29 });
    await seedClaim("c30", { rejectedDaysAgo: 30 });
    await seedClaim("c45", { rejectedDaysAgo: 45 });
    await seedClaim("c83", { rejectedDaysAgo: 83 });
    await seedClaim("cOk", { status: "dept_review", rejectedDaysAgo: 50 });

    const r1 = await processRejectedClaims(ctxAt());
    expect(r1).toMatchObject({ reminders30: 2, warnings83: 1, cancelled: 0, failed: 0 });
    const r2 = await processRejectedClaims(ctxAt());
    expect(r2).toMatchObject({ reminders30: 0, warnings83: 0, cancelled: 0 });
    // Next day: only c29 reaches 30 days; the others were already sent (keys are per claim + round + restoreNo + kind).
    const r3 = await processRejectedClaims(ctxAt(NOW + DAY));
    expect(r3).toMatchObject({ reminders30: 1, warnings83: 0, cancelled: 0 });

    const rem = await mailEvents("claim_reject_reminder_30");
    expect(rem.map((e) => e.claimId).sort()).toEqual(["c29", "c30", "c45"]);
    expect(rem[0].to).toEqual([{ kind: "claimant", email: "hong@example.com" }]);
    expect(rem[0].data).toMatchObject({ round: 1 });
    expect(rem.find((e) => e.claimId === "c30")!.id).toBe(mailEventIdOf(rejectMailKey("reminder30", "c30", { round: 1, restoreNo: 0 })));
    const warn = await mailEvents("claim_autocancel_warning_83");
    expect(warn.map((e) => e.claimId)).toEqual(["c83"]);

    // An already-expanded event is never reset to pending by a re-run.
    await db.doc(`mailEvents/${warn[0].id}`).update({ status: "expanded" });
    await processRejectedClaims(ctxAt());
    expect((await db.doc(`mailEvents/${warn[0].id}`).get()).get("status")).toBe("expanded");
  });

  it("auto-cancels at 90 days: releases reservations, bumps linkVersion, records event and mail; re-run is a no-op", async () => {
    await seedClaim("c90", { rejectedDaysAgo: 90 });
    const { sha, metaKey } = await seedReservations("c90");
    await db.doc("claims/c90").update({ revisionDraftId: "rev-1" });

    const r = await processRejectedClaims(ctxAt());
    expect(r).toMatchObject({ cancelled: 1 });
    const c = await claim("c90");
    expect(c.status).toBe("cancelled");
    expect(c.cancelled).toMatchObject({ by: "auto" });
    expect(c.linkVersion).toBe(2);
    expect(c.closedAt).toBeTruthy();
    expect(c.revisionDraftId).toBeNull();
    expect(c.assignee).toBeNull();

    expect((await db.doc(`receiptFileHashes/${sha}`).get()).get("status")).toBe("released");
    expect((await db.doc(`receiptMetaKeys/${metaKey}/members/c90_r1`).get()).get("status")).toBe("released");
    const sum = (await db.doc(`receiptMetaKeys/${metaKey}`).get()).data()!;
    expect(sum.activeCount).toBe(0);
    expect(sum.version).toBe(2);
    expect((await db.doc("receiptReservations/c90").get()).get("status")).toBe("released");

    const ev = (await db.collection("claims/c90/events").get()).docs.map((d) => d.data());
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "cancelled", actor: "system", fromStatus: "rejected", toStatus: "cancelled", round: 1 });
    expect(ev[0].details).toMatchObject({ by: "auto" });
    const mail = await mailEvents("claim_cancelled");
    expect(mail).toHaveLength(1);
    expect(mail[0].data).toMatchObject({ by: "auto", claimNo: c.claimNo });

    const again = await processRejectedClaims(ctxAt(NOW + DAY));
    expect(again).toMatchObject({ cancelled: 0, candidates: 0 });
    expect(await mailEvents("claim_cancelled")).toHaveLength(1);
    expect((await claim("c90")).linkVersion).toBe(2);
  });

  it("a restore (restoreNo+1, restoredAt) starts a new timeline; a late run of the old one does nothing", async () => {
    await seedClaim("cr", { rejectedDaysAgo: 40 });
    await processRejectedClaims(ctxAt());
    expect(await mailEvents("claim_reject_reminder_30")).toHaveLength(1);

    // Restore has its own timestamp while the original rejection is preserved.
    await db.doc("claims/cr").update({ restoreNo: 1, "rejection.at": ago(95), restoreInfo: { restoredAt: ago(5), reason: "복구", fromStatus: "rejected" }, linkVersion: 3 });
    // The old timeline's auto-cancel (restoreNo 0), run late, must not cancel the restored claim.
    expect(await autoCancelClaim("cr", { round: 1, restoreNo: 0 }, ctxAt(NOW + 60 * DAY).today)).toBe(false);
    // Even with the right restoreNo it re-checks the real deadline from the new rejection.at.
    expect(await autoCancelClaim("cr", { round: 1, restoreNo: 1 }, ctxAt().today)).toBe(false);
    expect((await claim("cr")).status).toBe("rejected");

    // 30 days after the restore: a new reminder (new key with restoreNo 1).
    const r = await processRejectedClaims(ctxAt(NOW + 25 * DAY));
    expect(r).toMatchObject({ reminders30: 1 });
    const rem = await mailEvents("claim_reject_reminder_30");
    expect(rem.map((e) => e.id).sort()).toEqual(
      [rejectMailKey("reminder30", "cr", { round: 1, restoreNo: 0 }), rejectMailKey("reminder30", "cr", { round: 1, restoreNo: 1 })].map(mailEventIdOf).sort(),
    );
    // 90 days after the restore: cancelled.
    expect(await processRejectedClaims(ctxAt(NOW + 85 * DAY))).toMatchObject({ cancelled: 1 });
    expect((await claim("cr")).status).toBe("cancelled");
  });

  it("resubmit that commits first wins over auto-cancel (stale candidate and concurrent run)", async () => {
    // Stale candidate: the claim was resubmitted (round 2) after the job listed it.
    await seedClaim("cs", { rejectedDaysAgo: 95 });
    await db.doc("claims/cs").update({ status: "dept_review", round: 2 });
    expect(await autoCancelClaim("cs", { round: 1, restoreNo: 0 }, ctxAt().today)).toBe(false);
    expect((await claim("cs")).status).toBe("dept_review");

    // Concurrent: a stand-in resubmit transaction (checks rejected + same round, as resubmit.ts does) races the
    // auto-cancel. Exactly one of them wins, every time.
    for (let i = 0; i < 4; i++) {
      const id = `race${i}`;
      await seedClaim(id, { rejectedDaysAgo: 91 });
      await seedReservations(id, { sha: `sha-${id}`, metaKey: `2026-11-0${i + 1}_12000` });
      const resubmit = db.runTransaction(async (tx) => {
        const c = (await tx.get(db.doc(`claims/${id}`))).data() as any;
        if (c.status !== "rejected" || c.round !== 1) return false;
        tx.update(db.doc(`claims/${id}`), { status: "dept_review", round: 2, updatedAt: Timestamp.now() });
        return true;
      });
      const cancel = autoCancelClaim(id, { round: 1, restoreNo: 0 }, ctxAt().today);
      const [resubmitted, cancelled] = await Promise.all([resubmit, cancel]);
      expect(resubmitted !== cancelled).toBe(true);
      const c = await claim(id);
      expect(c.status).toBe(cancelled ? "cancelled" : "dept_review");
      expect((await db.doc(`receiptReservations/${id}`).get()).get("status")).toBe(cancelled ? "released" : "active");
    }
  });

  it("missed runs: a claim first seen at day 85 gets only the warning; at day 95 only the cancel", async () => {
    await seedClaim("m85", { rejectedDaysAgo: 85 });
    await seedClaim("m95", { rejectedDaysAgo: 95 });
    expect(await processRejectedClaims(ctxAt())).toMatchObject({ reminders30: 0, warnings83: 1, cancelled: 1 });
    expect(await mailEvents("claim_reject_reminder_30")).toHaveLength(0);
  });
});
