// claimantEmailKey backfill and reconciliation for receiptMetaKeys members (design 6.10 구성원 문서에 청구자 이메일 키
// 추가; 14장 "구성원 claimantEmailKey 병합 채우기(요약 version 불변)·대조·이관 중 변경").
import { beforeEach, describe, expect, it } from "vitest";
import { FieldValue } from "firebase-admin/firestore";
import { resetEmulators } from "../helpers";
import { db } from "../../src/lib/firebase";
import { metaKeyOf, memberIdOf } from "../../src/duplicates/keys";
import { backfillMemberEmailKeys, reconcileMemberEmailKeys } from "../../src/duplicates/ownBackfill";
import { summary } from "./fixtures";
import { gateOn, ownClaim } from "./ownFixtures";

beforeEach(async () => {
  await resetEmulators();
});

let n = 0;
const r = (receiptId: string, merchant: string | null, amount = 5000) => ({ receiptId, date: "2026-10-01", amount, merchant, files: [{ fileId: `f_${receiptId}_${n++}` }] });
const KEY = metaKeyOf("2026-10-01", 5000);
const member = (claimId: string, receiptId = "r1") => db.doc(`receiptMetaKeys/${KEY}/members/${memberIdOf(claimId, receiptId)}`);

/** Members written before 6.10: drop the key the fixtures wrote. */
async function legacy(claimId: string, receiptId = "r1") {
  await member(claimId, receiptId).update({ claimantEmailKey: FieldValue.delete() });
}

describe("backfillMemberEmailKeys / reconcileMemberEmailKeys", () => {
  it("fills only the key from the claim; summary activeCount/merchantCounts/version untouched; idempotent", async () => {
    await ownClaim("a", "a@example.com", [r("r1", "Costco")]);
    await ownClaim("b", "b@example.com", [r("r1", null)]);
    await legacy("a");
    await legacy("b");
    const before = await summary(KEY);
    const mBefore = (await member("a").get()).data()!;

    let rec = await reconcileMemberEmailKeys();
    expect(rec).toMatchObject({ match: false, missing: 2 });

    const rep = await backfillMemberEmailKeys();
    expect(rep).toMatchObject({ keys: 1, members: 2, updated: 2, alreadyDone: 0, failed: [] });
    expect((await member("a").get()).get("claimantEmailKey")).toBe("a@example.com");
    expect((await member("b").get()).get("claimantEmailKey")).toBe("b@example.com");
    const after = await summary(KEY);
    expect({ a: after.activeCount, m: after.merchantCounts, v: after.version }).toEqual({ a: before.activeCount, m: before.merchantCounts, v: before.version });
    // Only that one field changed on the member.
    const { claimantEmailKey, ...rest } = (await member("a").get()).data()!;
    const { claimantEmailKey: _x, ...restBefore } = mBefore;
    expect(rest).toEqual(restBefore);
    expect(claimantEmailKey).toBe("a@example.com");

    expect(await backfillMemberEmailKeys()).toMatchObject({ updated: 0, alreadyDone: 2 });
    rec = await reconcileMemberEmailKeys();
    expect(rec).toMatchObject({ match: true, members: 2, missing: 0, mismatched: 0 });
    expect((await db.doc("ownDupMigration/memberEmailKeys").get()).get("reconcile.match")).toBe(true);
  });

  it("reconcile catches a member whose key differs from its claim and members added or changed meanwhile; never flips the gate", async () => {
    await ownClaim("a", "a@example.com", [r("r1", "Costco")]);
    await backfillMemberEmailKeys();
    await member("a").update({ claimantEmailKey: "wrong@example.com" });
    // A member registered during the migration (new writes already carry the key) and a legacy one added late.
    await ownClaim("c", "c@example.com", [r("r1", "Costco")]);
    await ownClaim("d", "d@example.com", [r("r1", "Costco")]);
    await legacy("d");
    let rec = await reconcileMemberEmailKeys();
    expect(rec).toMatchObject({ match: false, mismatched: 1, missing: 1, members: 3 });
    await backfillMemberEmailKeys();
    rec = await reconcileMemberEmailKeys();
    expect(rec.match).toBe(true);
    expect((await db.doc("settings/features").get()).exists).toBe(false);

    await gateOn();
    await reconcileMemberEmailKeys();
    expect((await db.doc("settings/features").get()).get("ownDuplicateCheck")).toBe(true);
  });

  it("a member whose claim document is gone is reported, not invented", async () => {
    await ownClaim("a", "a@example.com", [r("r1", "Costco")]);
    await legacy("a");
    await db.doc("claims/a").delete();
    const rep = await backfillMemberEmailKeys();
    expect(rep.failed).toHaveLength(1);
    expect(rep.failed[0]).toContain("claim_missing");
    expect((await member("a").get()).get("claimantEmailKey")).toBeUndefined();
    expect((await reconcileMemberEmailKeys()).claimMissing).toBe(1);
  });
});
