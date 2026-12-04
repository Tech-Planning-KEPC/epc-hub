import type { Transaction } from "firebase-admin/firestore";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { raiseAlert } from "../lib/opsAlert";
import {
  confirmSignatureDeletion,
  recordSignatureDeletionTx,
  signatureSubjectHash,
  type SignatureDeletion,
} from "./ledger";

export const signatureRestoreHold = () => process.env.SIGNATURE_RESTORE_HOLD === "1";
export const holderRevocationRef = (accountId: string, holderRound: number) =>
  db.doc(`holderRevocations/${accountId}_${holderRound}`);

export async function proofHolderState(tx: Transaction, accountId: string, holderRound: number): Promise<"active" | "revoked" | "quarantined"> {
  const [holder, revocation, restoreBlock] = await tx.getAll(
    db.doc(`users/${accountId}`),
    holderRevocationRef(accountId, holderRound),
    db.doc(`signatureRestoreBlocks/${signatureSubjectHash("holder", accountId, holderRound)}`),
  );
  if (!holder.exists || revocation.exists || Number(holder.get("holderRound")) > holderRound ||
      restoreBlock.get("reason") === "journal_confirmed") return "revoked";
  if (restoreBlock.exists || holder.get("resettingFor") === "quarantine") return "quarantined";
  return "active";
}

export function revokeHolderSignaturesTx(tx: Transaction, deletion: SignatureDeletion, reason: "reset" | "closed") {
  tx.set(holderRevocationRef(deletion.accountId, deletion.holderRound), {
    reason, deletionKey: deletion.key, at: FieldValue.serverTimestamp(),
  });
  recordSignatureDeletionTx(tx, deletion);
}

export async function cleanupHolderSignaturePage(deletion: SignatureDeletion, cap: number) {
  const { accountId, holderRound } = deletion;
  const rows = [
    await db.collectionGroup("approvalProofs").where("accountId", "==", accountId).where("holderRound", "==", holderRound).limit(cap).get(),
    await db.collection("signatureOperations").where("accountId", "==", accountId).where("holderRound", "==", holderRound).limit(cap).get(),
    await db.collection(`users/${accountId}/holders/${holderRound}/signatureLibrary`).limit(cap).get(),
  ];
  const refs = rows.flatMap((page) => page.docs.map((doc) => doc.ref)).slice(0, cap);
  const batch = db.batch();
  refs.forEach((ref) => batch.delete(ref));
  if (refs.length) {
    await batch.commit();
    return { deleted: refs.length, done: false };
  }
  const roundRef = db.doc(`users/${accountId}/holders/${holderRound}`);
  batch.delete(roundRef.collection("signatureConsents").doc("current"));
  batch.delete(roundRef.collection("signatureCounts").doc("current"));
  batch.update(db.doc(`signatureDeletions/${deletion.key}`), { status: "done", purgedAt: FieldValue.serverTimestamp() });
  await batch.commit();
  return { deleted: 0, done: true };
}

export async function cleanupSignatureDeletions(nowMs: number, budget: number) {
  if (signatureRestoreHold()) return { done: true, counts: {} };
  const pending = await db.collection("signatureDeletions").where("status", "in", ["pending", "confirmed"]).limit(30).get();
  let batches = 0;
  let deleted = 0;
  let failed = 0;
  for (const row of pending.docs) {
    const deletion = row.data() as SignatureDeletion;
    if (Number((row.get("createdAt") as Timestamp | undefined)?.toMillis()) < nowMs - 86_400_000) {
      await raiseAlert("signature_purge_overdue", "계정 서명 정리가 24시간 안에 끝나지 않았습니다.", deletion.key, {});
    }
    try {
      await confirmSignatureDeletion(deletion);
      if (deletion.kind === "holder") {
        const result = await cleanupHolderSignaturePage(deletion, Math.max(1, Math.min(500, budget)));
        batches++;
        deleted += result.deleted;
      } else if (deletion.signatureId) {
        const ref = db.doc(`users/${deletion.accountId}/holders/${deletion.holderRound}/signatureLibrary/${deletion.signatureId}`);
        const batch = db.batch();
        batch.delete(ref);
        batch.update(row.ref, { status: "done", purgedAt: FieldValue.serverTimestamp() });
        await batch.commit();
        deleted++;
      }
    } catch {
      failed++;
    }
  }
  // The scheduler continues from the unfinished first page; successfully removed rows cannot recur.
  return { done: pending.empty || failed > 0, failed, counts: { batches, deleted } };
}
