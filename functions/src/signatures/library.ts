import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { precondition } from "../lib/errors";
import { writeAudit } from "../lib/audit";
import { normalizeDrawnSignature, SIGNATURE_PROCESSING_VERSION, signaturePngSchema } from "./image";
import {
  signatureCountRef, signatureIdSchema, signatureLibrary, signatureLibraryRef, type SignatureLibraryDoc,
} from "./libraryData";
import { signatureCallableOptions } from "./mode";
import {
  cancelUncommittedSignatureDeletion, confirmSignatureDeletion, prepareSignatureDeletion, recordSignatureDeletionTx,
  signatureDeletion, signatureDeletionRef, signatureSubjectHash,
} from "./ledger";
import { readSignatureAi, readSignatureConsent, recheckSignatureStaff, requireSignatureStaff } from "./settings";
import { getSavableExtraction, markExtractionSaved } from "./extraction";

const MAX_SAVED = 5;
const restoreBlock = (accountId: string, holderRound: number, signatureId: string) =>
  db.doc(`signatureRestoreBlocks/${signatureSubjectHash("saved", accountId, holderRound, signatureId)}`);

async function libraryCount(tx: Transaction, accountId: string, holderRound: number) {
  const ref = signatureCountRef(accountId, holderRound);
  const snap = await tx.get(ref);
  const savedCount = snap.get("count");
  if (snap.exists && (!Number.isInteger(savedCount) || savedCount < 0)) precondition("signature_library_unavailable");
  if (snap.exists) return { ref, count: savedCount as number };
  const existing = await tx.get(signatureLibrary(accountId, holderRound));
  return { ref, count: existing.docs.filter((doc) => !doc.get("deletionPending")).length };
}

export const listMySignaturesDef = defineCallable({
  schema: z.object({}).strict(),
  options: signatureCallableOptions,
}, async (_, req) => {
  req.rawRequest?.res?.set("Cache-Control", "private, no-store");
  const s = await requireSignatureStaff(req);
  return db.runTransaction(async (tx) => {
    const holderRound = await recheckSignatureStaff(tx, s);
    const [rows, ai, consent] = await Promise.all([
      tx.get(signatureLibrary(s.accountId, holderRound).orderBy("createdAt", "desc")),
      readSignatureAi(tx),
      readSignatureConsent(tx, s.accountId, holderRound),
    ]);
    const docs = rows.docs.filter((snap) => !snap.get("deletionPending")).slice(0, MAX_SAVED);
    const blocks = docs.length ? await tx.getAll(...docs.map((snap) => restoreBlock(s.accountId, holderRound, snap.id))) : [];
    const items = docs.flatMap((snap, i) => {
      const d = snap.data() as SignatureLibraryDoc;
      return !blocks[i]?.exists && Buffer.isBuffer(d.png) ? [{
        signatureId: snap.id,
        alias: d.alias,
        createdAt: d.createdAt.toMillis(),
        pngBase64: d.png.toString("base64"),
      }] : [];
    });
    return { items, ai: { enabled: ai.enabled, noticeVersion: ai.noticeVersion, agreed: consent.agreed && consent.noticeVersion === ai.noticeVersion } };
  });
});

const aliasSchema = z.string().max(30).trim().optional();
const saveInput = z.union([
  z.object({ alias: aliasSchema, pngBase64: signaturePngSchema }).strict(),
  z.object({ alias: aliasSchema, operationId: signatureIdSchema }).strict(),
]);

export const saveMySignatureDef = defineCallable({
  schema: saveInput,
  options: { ...signatureCallableOptions, memory: "512MiB", concurrency: 2 },
}, async (data, req) => {
  const s = await requireSignatureStaff(req);
  // Check holder/restore blocking before expensive input processing.
  await db.runTransaction((tx) => recheckSignatureStaff(tx, s));
  const normalized = "pngBase64" in data ? await normalizeDrawnSignature(data.pngBase64) : null;
  const signatureId = randomUUID();
  return db.runTransaction(async (tx) => {
    const holderRound = await recheckSignatureStaff(tx, s);
    const count = await libraryCount(tx, s.accountId, holderRound);
    if (count.count >= MAX_SAVED) precondition("signature_library_limit");
    const extraction = "operationId" in data ? await getSavableExtraction(tx, s, holderRound, data.operationId) : null;
    const bytes = normalized ?? extraction;
    if (!bytes) precondition("signature_image_invalid");
    const ref = signatureLibraryRef(s.accountId, holderRound, signatureId);
    tx.create(ref, {
      png: bytes.png,
      hash: bytes.hash,
      alias: data.alias ?? null,
      createdAt: Timestamp.now(),
      processingVersion: SIGNATURE_PROCESSING_VERSION,
    } satisfies SignatureLibraryDoc);
    tx.set(count.ref, { count: count.count + 1 });
    if (extraction) markExtractionSaved(tx, extraction.ref);
    writeAudit(tx, { action: "signature.saved", actor: { accountId: s.accountId, authUid: s.uid } });
    return { signatureId };
  });
});

export const deleteMySignatureDef = defineCallable({
  schema: z.object({ signatureId: signatureIdSchema }).strict(),
  options: signatureCallableOptions,
}, async ({ signatureId }, req) => {
  const s = await requireSignatureStaff(req);
  const operationId = "signature-delete:" + signatureId;
  const initial = await db.runTransaction(async (tx) => {
    const holderRound = await recheckSignatureStaff(tx, s);
    const deletion = signatureDeletion("saved", operationId, s.accountId, holderRound, signatureId);
    const [entry, block, committed] = await tx.getAll(
      signatureLibraryRef(s.accountId, holderRound, signatureId),
      restoreBlock(s.accountId, holderRound, signatureId),
      signatureDeletionRef(deletion.key),
    );
    if (block.exists) precondition("signature_library_unavailable");
    return { deletion, exists: entry.exists, committed: committed.exists };
  });
  if (!initial.exists && !initial.committed) return { ok: true };
  let deletion = initial.deletion;
  const ref = signatureLibraryRef(deletion.accountId, deletion.holderRound, signatureId);
  if (!initial.committed) {
    try {
      deletion = await prepareSignatureDeletion("saved", operationId, s.accountId, deletion.holderRound, signatureId);
    } catch {
      precondition("signature_deletion_pending");
    }
    try {
      await db.runTransaction(async (tx) => {
        const holderRound = await recheckSignatureStaff(tx, s);
        if (holderRound !== deletion.holderRound) precondition("signature_library_unavailable");
        const [entry, block, committed] = await tx.getAll(ref,
          restoreBlock(s.accountId, holderRound, signatureId), signatureDeletionRef(deletion.key));
        if (committed.exists) return;
        if (!entry.exists || entry.get("deletionPending") || block.exists) precondition("signature_library_unavailable");
        const count = await libraryCount(tx, s.accountId, holderRound);
        recordSignatureDeletionTx(tx, deletion);
        tx.update(ref, { deletionPending: true });
        tx.set(count.ref, { count: Math.max(0, count.count - 1) });
        writeAudit(tx, { action: "signature.delete", actor: { accountId: s.accountId, authUid: s.uid } });
      });
    } catch (error) {
      if (error instanceof HttpsError) {
        // A validation refusal closes the external preparation; uncertain commit outcomes stay recoverable.
        try {
          await cancelUncommittedSignatureDeletion(deletion);
        } catch {
          precondition("signature_deletion_pending");
        }
        throw error;
      }
      precondition("signature_deletion_pending");
    }
  }
  try {
    await confirmSignatureDeletion(deletion);
    const batch = db.batch();
    batch.delete(ref);
    batch.update(signatureDeletionRef(deletion.key), { status: "done", purgedAt: FieldValue.serverTimestamp() });
    await batch.commit();
  } catch {
    precondition("signature_deletion_pending");
  }
  return { ok: true };
});
