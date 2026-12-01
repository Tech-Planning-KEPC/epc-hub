// Claim deletion scope (10.4 보관 기간, 6.10: duplicateRefs goes with the claim).
import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { CLAIM_SUBCOLLECTIONS, purgeClaimDocuments } from "../../src/jobs/cleanup";
import { resetEmulators } from "../helpers";

beforeEach(async () => {
  await resetEmulators();
});

async function seed(id: string, status: string) {
  await db.doc(`claims/${id}`).set({ claimNo: `2019-${id}`, status, closedAt: Timestamp.fromMillis(Date.UTC(2019, 0, 1)) });
  await db.doc(`claims/${id}/duplicateRefs/1`).set({ round: 1, receipts: {} });
  await db.doc(`claims/${id}/duplicateRefs/2`).set({ round: 2, receipts: {} });
  await db.doc(`claims/${id}/rounds/1`).set({ round: 1 });
  await db.doc(`claims/${id}/rounds/1/private/contact`).set({ x: 1 });
  await db.doc(`claims/${id}/events/e1`).set({ type: "submitted" });
  await db.doc(`claims/${id}/files/f1`).set({ fileId: "f1" });
  await db.doc(`claims/${id}/finance/duplicateReview`).set({ claimId: id });
}

describe("purgeClaimDocuments", () => {
  it("deletes the claim with duplicateRefs and every other subcollection", async () => {
    expect(CLAIM_SUBCOLLECTIONS).toContain("duplicateRefs");
    await seed("old", "deposited");
    const r = await purgeClaimDocuments("old");
    expect(r.deleted).toBe(true);
    expect(r.subcollections.duplicateRefs).toBe(2);
    expect((await db.collection("claims/old/duplicateRefs").get()).size).toBe(0);
    expect((await db.doc("claims/old/rounds/1/private/contact").get()).exists).toBe(false);
    expect((await db.doc("claims/old").get()).exists).toBe(false);
  });

  it("refuses a claim that has not ended", async () => {
    await seed("live", "dept_review");
    await expect(purgeClaimDocuments("live")).rejects.toThrow("claim_not_ended");
    expect((await db.doc("claims/live/duplicateRefs/1").get()).exists).toBe(true);
  });
});
