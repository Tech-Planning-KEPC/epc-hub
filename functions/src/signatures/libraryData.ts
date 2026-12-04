import { z } from "zod";
import type { Timestamp, Transaction } from "firebase-admin/firestore";
import { db } from "../lib/firebase";
import { sha256Hex } from "../lib/links";
import { signatureSubjectHash } from "./ledger";

export const signatureIdSchema = z.string().uuid();
export const MAX_SAVED_SIGNATURES = 5;
export interface SignatureLibraryDoc {
  png: Buffer;
  hash: string;
  alias: string | null;
  createdAt: Timestamp;
  processingVersion: string;
  deletionPending?: boolean;
}

export const holderSignatureRef = (accountId: string, holderRound: number) =>
  db.doc(`users/${accountId}/holders/${holderRound}`);
export const signatureLibrary = (accountId: string, holderRound: number) =>
  holderSignatureRef(accountId, holderRound).collection("signatureLibrary");
export const signatureLibraryRef = (accountId: string, holderRound: number, signatureId: string) =>
  signatureLibrary(accountId, holderRound).doc(signatureId);
export const signatureCountRef = (accountId: string, holderRound: number) =>
  holderSignatureRef(accountId, holderRound).collection("signatureCounts").doc("current");
export const signatureConsentRef = (accountId: string, holderRound: number) =>
  holderSignatureRef(accountId, holderRound).collection("signatureConsents").doc("current");


export const savedSignatureRestoreBlock = (accountId: string, holderRound: number, signatureId: string) =>
  db.doc(`signatureRestoreBlocks/${signatureSubjectHash("saved", accountId, holderRound, signatureId)}`);

export function usableSavedSignature(value: SignatureLibraryDoc | undefined): value is SignatureLibraryDoc {
  return !!value && !value.deletionPending && Buffer.isBuffer(value.png) && value.png.length > 0 && value.hash === sha256Hex(value.png);
}

export async function readUsableSignatures(tx: Transaction, accountId: string, holderRound: number) {
  const rows = await tx.get(signatureLibrary(accountId, holderRound));
  const candidates = rows.docs
    .filter((doc) => !doc.get("deletionPending"))
    .map((doc) => ({ id: doc.id, value: doc.data() as SignatureLibraryDoc }))
    .sort((a, b) => (b.value.createdAt?.toMillis?.() ?? 0) - (a.value.createdAt?.toMillis?.() ?? 0))
    .slice(0, MAX_SAVED_SIGNATURES)
    .filter(({ id, value }) => signatureIdSchema.safeParse(id).success && usableSavedSignature(value));
  if (!candidates.length) return [];
  const blocks = await tx.getAll(...candidates.map(({ id }) => savedSignatureRestoreBlock(accountId, holderRound, id)));
  return candidates.filter((_, index) => !blocks[index].exists);
}
