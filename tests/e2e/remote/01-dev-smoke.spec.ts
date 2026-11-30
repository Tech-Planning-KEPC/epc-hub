// A12 real-environment smoke test: the claimant flow on the deployed site, checked on the server side.
// Covers anonymous sign-in, App Check (monitor), email code, upload through Storage rules (cross-service
// firestore.get), submit (sharp re-encode, hashes, reservations, routing), mail events, duplicate scan job.
import { expect, test } from "@playwright/test";
import { claimIdByNo, clearRateLimits, db, getClaim, waitFor } from "../helpers/admin";
import { COMMITTEE } from "../helpers/accounts";
import { pastDate, randomAmount, randomMerchant, submitNewClaim, uniqueEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";

test.beforeEach(async () => clearRateLimits());

test("claimant submits on the deployed site and the server processes it", async ({ page }, info) => {
  const email = uniqueEmail(`dev-${info.project.name}`);
  const receipts = [
    { file: await receiptJpeg(`dev-${info.project.name}-a`), date: pastDate(3), merchant: randomMerchant("E2E Costco"), amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "실환경 점검" },
  ];
  const { claimNo, total } = await submitNewClaim(page, {
    email,
    committee: COMMITTEE.code,
    dept: COMMITTEE.deptCode,
    receipts,
    claimant: { nameKo: "점검", nameEn: "SMOKE TEST", phone: "213-555-0101" },
  });
  const claimId = await claimIdByNo(claimNo);
  const claim = await getClaim(claimId);
  expect(claim.status).toBe("dept_review");
  expect(claim.totalCents).toBe(total);
  // The seed leader account is unregistered, so the claim waits on it (6.3).
  expect(claim.assignee.accountId).toBe("sunday-worship");
  expect(claim.viewerIds).toEqual(expect.arrayContaining(["sunday-worship", "worship-chair"]));

  const files = await db.collection(`claims/${claimId}/files`).get();
  expect(files.size).toBe(1);
  const f = files.docs[0].data();
  expect(f.contentType).toBe("image/jpeg");
  expect(f.originalSha256).toMatch(/^[0-9a-f]{64}$/);
  expect((await db.doc(`receiptFileHashes/${f.originalSha256}`).get()).exists).toBe(true);

  const events = await db.collection("mailEvents").where("claimId", "==", claimId).get();
  const types = events.docs.map((d) => d.get("type"));
  expect(types).toContain("claim_received");

  const scan = await waitFor("duplicate scan finished", async () => {
    const s = (await getClaim(claimId)).duplicateScan;
    return s && s.status !== "pending" ? s : null;
  }, 180_000, 3000);
  expect(["done", "partial"]).toContain(scan.status);
  console.log(`claim ${claimNo} (${claimId}) ok; scan=${scan.status}; mail types=${types.join(",")}`);
});
