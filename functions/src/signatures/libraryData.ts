import { z } from "zod";
import type { Timestamp } from "firebase-admin/firestore";
import { db } from "../lib/firebase";

export const signatureIdSchema = z.string().uuid();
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
