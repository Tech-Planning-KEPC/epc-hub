import { createHash } from "node:crypto";
import type { Transaction } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { db, FieldValue } from "../lib/firebase";
import { currentProjectId } from "../lib/env";

export interface SignatureDeletion {
  kind: "saved" | "holder";
  key: string;
  accountId: string;
  holderRound: number;
  signatureId?: string;
  subjectHash: string;
}
type Marker = "prepared" | "confirmed" | "cancelled";

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
export function signatureSubjectHash(kind: SignatureDeletion["kind"], accountId: string, holderRound: number, signatureId?: string) {
  return hash(JSON.stringify([kind, accountId, holderRound, signatureId ?? null]));
}

export function signatureDeletion(kind: SignatureDeletion["kind"], operationId: string, accountId: string, holderRound: number, signatureId?: string): SignatureDeletion {
  const subjectHash = signatureSubjectHash(kind, accountId, holderRound, signatureId);
  return { kind, key: hash(JSON.stringify([operationId, subjectHash])), accountId, holderRound, signatureId, subjectHash };
}

async function appendMarker(deletion: SignatureDeletion, marker: Marker) {
  const data = { kind: deletion.kind, key: deletion.key, subjectHash: deletion.subjectHash, marker, at: new Date().toISOString() };
  if (process.env.FUNCTIONS_EMULATOR === "true" || (process.env.FIRESTORE_EMULATOR_HOST && currentProjectId().startsWith("demo-"))) {
    try {
      await db.doc(`signatureLedgerEmulator/${deletion.key}_${marker}`).create(data);
    } catch (error) {
      if ((error as { code?: number }).code !== 6) throw error;
    }
    return;
  }
  const project = currentProjectId();
  if (!project) throw new Error("signature_ledger_project_missing");
  const bucket = getStorage().bucket(`${project}-signature-ledger`);
  const file = bucket.file(`v1/${deletion.key}/${marker}.json`);
  try {
    await file.save(JSON.stringify(data), { resumable: false, contentType: "application/json", preconditionOpts: { ifGenerationMatch: 0 } });
  } catch (error) {
    if (Number((error as { code?: number }).code) !== 412) throw error;
  }
}

export async function prepareSignatureDeletion(kind: SignatureDeletion["kind"], operationId: string, accountId: string, holderRound: number, signatureId?: string) {
  const deletion = signatureDeletion(kind, operationId, accountId, holderRound, signatureId);
  await appendMarker(deletion, "prepared");
  return deletion;
}

export const signatureDeletionRef = (key: string) => db.doc(`signatureDeletions/${key}`);

export function recordSignatureDeletionTx(tx: Transaction, deletion: SignatureDeletion) {
  tx.create(signatureDeletionRef(deletion.key), { ...deletion, status: "pending", createdAt: FieldValue.serverTimestamp() });
}

export async function confirmSignatureDeletion(deletion: SignatureDeletion) {
  const ref = signatureDeletionRef(deletion.key);
  const snap = await ref.get();
  if (!snap.exists) throw new Error("signature_deletion_commit_missing");
  if (snap.get("status") !== "pending") return;
  await appendMarker(deletion, "confirmed");
  await db.runTransaction(async (tx) => {
    if ((await tx.get(ref)).get("status") === "pending") {
      tx.update(ref, { status: "confirmed", confirmedAt: FieldValue.serverTimestamp() });
    }
  });
}

export async function cancelUncommittedSignatureDeletion(deletion: SignatureDeletion) {
  // A concurrent copy of the request can still commit. Its confirmed marker takes precedence at restore.
  await appendMarker(deletion, "cancelled");
}
