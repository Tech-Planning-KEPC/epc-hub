import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/lib/firebase";
import {
  cleanupHolderSignaturePage,
  cleanupSignatureDeletions,
  holderRevocationRef,
  proofHolderState,
  revokeHolderSignaturesTx,
} from "../../src/signatures/lifecycle";
import {
  confirmSignatureDeletion,
  prepareSignatureDeletion,
  signatureDeletionRef,
  signatureSubjectHash,
} from "../../src/signatures/ledger";
import { resetEmulators, seedActiveAccount } from "../helpers";

beforeEach(resetEmulators);

describe("Q70 signature life cycle", () => {
  it("blocks quarantine without deleting records and blocks a restored holder by journal hash", async () => {
    await seedActiveAccount("sig-leader", "dept", "10.1");
    const user = db.doc("users/sig-leader");
    const proof = db.doc("claims/a/approvalProofs/1_0_dept");
    await proof.set({ accountId: "sig-leader", holderRound: 1, png: Buffer.from([1]) });
    const state = () => db.runTransaction((tx) => proofHolderState(tx, "sig-leader", 1), { readOnly: true });
    expect(await state()).toBe("active");
    await user.update({ status: "resetting", resettingFor: "quarantine" });
    expect(await state()).toBe("quarantined");
    expect((await proof.get()).exists).toBe(true);
    await user.update({ status: "active", resettingFor: null });
    expect(await state()).toBe("active");
    const block = db.doc(`signatureRestoreBlocks/${signatureSubjectHash("holder", "sig-leader", 1)}`);
    await block.set({ reason: "journal_pending" });
    expect(await state()).toBe("quarantined");
    await block.set({ reason: "cancelled_review" });
    expect(await state()).toBe("quarantined");
    await block.set({ reason: "journal_confirmed" });
    expect(await state()).toBe("revoked");
    expect((await holderRevocationRef("sig-leader", 1).get()).exists).toBe(false);
  });

  it("retires up to 500 proofs per batch, preserves newer holders and other approvers, and resumes", async () => {
    await seedActiveAccount("sig-leader", "dept", "10.1");
    const deletion = await prepareSignatureDeletion("holder", "reset-key", "sig-leader", 1);
    const batchWriter = db.bulkWriter();
    const writes = Array.from({ length: 1000 }, (_, i) => batchWriter.set(db.doc(`claims/claim-${i}/approvalProofs/1_0_dept`), {
      accountId: "sig-leader", holderRound: 1, png: Buffer.from([1]),
    }));
    await batchWriter.close();
    await Promise.all(writes);
    const retained = [
      db.doc("claims/claim-0/approvalProofs/1_0_chair"),
      db.doc("claims/claim-0/approvalProofs/2_0_dept"),
    ];
    await retained[0].set({ accountId: "other-chair", holderRound: 1 });
    await retained[1].set({ accountId: "sig-leader", holderRound: 2 });
    await db.doc("users/sig-leader/holders/1/signatureLibrary/demo").set({ png: Buffer.from([1]) });
    await db.doc("users/sig-leader/holders/1/signatureCounts/current").set({ count: 1 });
    await db.doc("signatureOperations/temporary").set({ accountId: "sig-leader", holderRound: 1 });

    await expect(confirmSignatureDeletion(deletion)).rejects.toThrow("signature_deletion_commit_missing");
    await db.runTransaction(async (tx) => revokeHolderSignaturesTx(tx, deletion, "reset"));
    const state = () => db.runTransaction((tx) => proofHolderState(tx, "sig-leader", 1), { readOnly: true });
    expect(await state()).toBe("revoked");
    await db.doc("users/sig-leader/holders/1").set({ round: 1, endedAt: new Date() });
    expect((await holderRevocationRef("sig-leader", 1).get()).exists).toBe(true);
    expect(await state()).toBe("revoked");
    await confirmSignatureDeletion(deletion);
    expect(await cleanupHolderSignaturePage(deletion, 500)).toEqual({ deleted: 500, done: false });
    expect((await signatureDeletionRef(deletion.key).get()).get("status")).toBe("confirmed");
    const second = await cleanupHolderSignaturePage(deletion, 500);
    const third = await cleanupHolderSignaturePage(deletion, 500);
    expect(second.deleted + third.deleted).toBe(502);
    expect(await cleanupHolderSignaturePage(deletion, 500)).toEqual({ deleted: 0, done: true });
    expect((await signatureDeletionRef(deletion.key).get()).get("status")).toBe("done");
    for (const ref of retained) expect((await ref.get()).exists).toBe(true);
    expect((await db.doc("users/sig-leader/holders/1/signatureCounts/current").get()).exists).toBe(false);
  }, 30_000);

  it("recovers a confirmed saved-signature delete after the callable stops", async () => {
    const deletion = await prepareSignatureDeletion("saved", "delete-once", "sig-leader", 1, "example-signature");
    const ref = db.doc("users/sig-leader/holders/1/signatureLibrary/example-signature");
    await ref.set({ deletionPending: true });
    await signatureDeletionRef(deletion.key).create({ ...deletion, status: "pending" });
    expect((await cleanupSignatureDeletions(Date.now(), 50)).counts).toMatchObject({ deleted: 1 });
    expect((await ref.get()).exists).toBe(false);
    expect((await signatureDeletionRef(deletion.key).get()).get("status")).toBe("done");
  });
});
