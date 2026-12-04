import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { denied, precondition } from "../lib/errors";
import { sha256Hex } from "../lib/links";
import { recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { writeAudit } from "../lib/audit";
import { claimRef, getClaimTx, type ClaimDoc } from "../claims/common";
import { assertNotDelegatedAway, checkTurn } from "../claims/turn";
import type { ApprovalRecord, UserAccount } from "../shared/types";
import { approvalContactHash, readApproverContact, type ApprovalContact } from "./contact";
import { signatureIdSchema, signatureLibraryRef, type SignatureLibraryDoc } from "./libraryData";
import { proofHolderState, signatureRestoreHold } from "./lifecycle";
import { signatureSubjectHash } from "./ledger";
import { readSignatureMode, signatureCallableOptions, signatureSettingsRef, type SignatureModeState } from "./mode";

export const signatureStageSchema = z.enum(["dept", "chair"]);
export type SignatureStage = z.infer<typeof signatureStageSchema>;
export const approvalOperationIdSchema = z.string().uuid();
const targetFields = { claimId: z.string().min(1).max(128), stage: signatureStageSchema, round: z.number().int().positive() };
type ApprovalTarget = { claimId: string; stage: SignatureStage; round: number };
type Source = { kind: "direct"; pngBase64: string } | { kind: "saved"; signatureId: string };

interface BoundApproval extends ApprovalTarget {
  purpose: "approval";
  accountId: string;
  holderRound: number;
  mode: "required" | "outage";
}
interface PreparedApproval extends BoundApproval {
  status: "prepared";
  uid: string;
  restoreNo: number;
  assignmentVersion: number;
  redirectVersion: number;
  generation: number;
  outageId: string | null;
  contactHash: string;
  sourceId: string | null;
  png: Buffer | null;
  hash: string | null;
  expiresAt: Timestamp;
}
interface CompletedApproval extends BoundApproval {
  status: "completed";
  approvedAt: Timestamp;
  expiresAt: Timestamp;
}

export const approvalOperationRef = (id: string) => db.doc(`signatureOperations/${id}`);
export const approvalProofId = (round: number, restoreNo: number, stage: SignatureStage) => `${round}_${restoreNo}_${stage}`;
export interface ApprovalProof {
  accountId: string;
  holderRound: number;
  round: number;
  restoreNo: number;
  stage: SignatureStage;
  mode: "required" | "outage";
  generation: number;
  outageId: string | null;
  approvedAt: Timestamp;
  png: Buffer | null;
  hash: string | null;
  sourceId: string | null;
  contact: ApprovalContact;
}

export function assertSignatureRestoreAvailable() {
  if (signatureRestoreHold()) precondition("signature_restore_hold");
}

async function redirectVersion(tx: Transaction, claim: ClaimDoc) {
  const snap = await tx.get(db.doc(`departments/${claim.departmentCode}`));
  return Number(snap.get("redirectVersion") ?? 0);
}

export async function isSavedSignatureRestoreBlocked(tx: Transaction, accountId: string, holderRound: number, signatureId: string) {
  return (await tx.get(db.doc(`signatureRestoreBlocks/${signatureSubjectHash("saved", accountId, holderRound, signatureId)}`))).exists;
}

async function readSavedSignature(tx: Transaction, user: UserAccount, id: string) {
  const [saved, blocked] = await Promise.all([
    tx.get(signatureLibraryRef(user.accountId, user.holderRound, id)),
    isSavedSignatureRestoreBlocked(tx, user.accountId, user.holderRound, id),
  ]);
  const value = saved.data() as SignatureLibraryDoc | undefined;
  if (!value || value.deletionPending || blocked || !Buffer.isBuffer(value.png) || value.hash !== sha256Hex(value.png)) {
    precondition("signature_saved_missing");
  }
  return value;
}

async function prepare(target: ApprovalTarget, session: StaffSession, source: Source | null) {
  assertSignatureRestoreAvailable();
  const mode = source ? "required" : "outage";
  // Import image inspection only for the branch that accepts drawing bytes.
  const direct = source?.kind === "direct" ? await (await import("./image")).normalizeDrawnSignature(source.pngBase64) : null;
  const operationId = randomUUID();
  return db.runTransaction(async (tx) => {
    const [claim, user, settings] = await Promise.all([getClaimTx(tx, target.claimId), recheckStaffInTx(tx, session), readSignatureMode(tx)]);
    if (settings.mode !== mode) precondition("signature_mode_changed");
    checkTurn(claim, session, target);
    await assertNotDelegatedAway(tx, claim, session);
    if (target.stage === "chair" && claim.approvals.dept?.accountId === session.accountId) denied("same_account_twice");
    const [holderState, contact, delegation, saved] = await Promise.all([
      proofHolderState(tx, user.accountId, user.holderRound),
      readApproverContact(tx, user),
      redirectVersion(tx, claim),
      source?.kind === "saved" ? readSavedSignature(tx, user, source.signatureId) : Promise.resolve(null),
    ]);
    if (holderState !== "active") denied("signature_holder_unavailable");
    const signed = direct ?? saved;
    const operation: PreparedApproval = {
      purpose: "approval", status: "prepared", ...target, uid: session.uid, accountId: user.accountId, holderRound: user.holderRound,
      restoreNo: claim.restoreNo ?? 0, assignmentVersion: claim.assignmentVersion ?? 0, redirectVersion: delegation,
      mode, generation: settings.generation, outageId: settings.outageId, contactHash: approvalContactHash(contact),
      sourceId: source?.kind === "saved" ? source.signatureId : null,
      png: signed?.png ?? null, hash: signed?.hash ?? null,
      expiresAt: Timestamp.fromMillis(Date.now() + 600_000),
    };
    tx.create(approvalOperationRef(operationId), operation);
    return { operationId, mode, generation: settings.generation, expiresAt: operation.expiresAt.toMillis(),
      claimNo: claim.claimNo, round: target.round, restoreNo: operation.restoreNo, stage: target.stage,
      committeeName: claim.committeeName, departmentName: claim.departmentName, receiptCount: claim.entries.length,
      totalCents: claim.totalCents, contact, ...(signed ? { pngBase64: signed.png.toString("base64") } : {}) };
  });
}

export const prepareClaimApprovalDef = defineCallable({
  schema: z.object({ ...targetFields, source: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("direct"), pngBase64: z.string().min(1).max(2_097_152) }),
    z.object({ kind: z.literal("saved"), signatureId: signatureIdSchema }),
  ]) }), options: signatureCallableOptions,
}, async ({ source, ...target }, req) => {
  req.rawRequest?.res?.set("Cache-Control", "private, no-store");
  return prepare(target, await requireStaff(req, { types: ["dept", "chair"] }), source);
});

export const prepareUnsignedClaimApprovalDef = defineCallable({ schema: z.object(targetFields), options: signatureCallableOptions }, async (data, req) => {
  req.rawRequest?.res?.set("Cache-Control", "private, no-store");
  return prepare(data, await requireStaff(req, { types: ["dept", "chair"] }), null);
});

export async function lookupApprovalOperation(tx: Transaction, id: string, target: ApprovalTarget, user: UserAccount) {
  const data = (await tx.get(approvalOperationRef(id))).data() as PreparedApproval | CompletedApproval | undefined;
  if (!data || data.purpose !== "approval" || data.accountId !== user.accountId || data.holderRound !== user.holderRound ||
    data.claimId !== target.claimId || data.stage !== target.stage || data.round !== target.round || data.expiresAt.toMillis() <= Date.now()) {
    precondition("signature_preparation_stale");
  }
  return data;
}

/** Performs all source/consent reads before returning the write closure used by the approval transaction. */
export async function prepareApprovalProof(tx: Transaction, id: string, operation: PreparedApproval,
  settings: SignatureModeState, claim: ClaimDoc, user: UserAccount, session: StaffSession) {
  if (settings.mode !== operation.mode || settings.generation !== operation.generation || settings.outageId !== operation.outageId) {
    precondition("signature_mode_changed");
  }
  const [delegation, contact, state] = await Promise.all([
    redirectVersion(tx, claim), readApproverContact(tx, user), proofHolderState(tx, user.accountId, user.holderRound),
  ]);
  if (state !== "active") denied("signature_holder_unavailable");
  if (operation.uid !== session.uid || operation.restoreNo !== (claim.restoreNo ?? 0) ||
    operation.assignmentVersion !== (claim.assignmentVersion ?? 0) || operation.redirectVersion !== delegation) {
    precondition("signature_preparation_stale");
  }
  if (operation.contactHash !== approvalContactHash(contact)) precondition("signature_contact_changed");
  if (operation.sourceId && (await readSavedSignature(tx, user, operation.sourceId)).hash !== operation.hash) {
    precondition("signature_saved_missing");
  }
  if (operation.mode === "required" && (!Buffer.isBuffer(operation.png) || operation.hash !== sha256Hex(operation.png))) {
    precondition("signature_preparation_stale");
  }
  const proofId = approvalProofId(operation.round, operation.restoreNo, operation.stage);
  const evidence = { mode: operation.mode, generation: operation.generation, outageId: operation.outageId };
  return {
    evidence,
    commit(record: ApprovalRecord) {
      const proof: ApprovalProof = {
        accountId: operation.accountId, holderRound: operation.holderRound, round: operation.round, restoreNo: operation.restoreNo,
        stage: operation.stage, mode: operation.mode, generation: operation.generation, outageId: operation.outageId,
        approvedAt: Timestamp.fromMillis(record.at.toMillis()), png: operation.png, hash: operation.hash, sourceId: operation.sourceId, contact,
      };
      tx.create(claimRef(operation.claimId).collection("approvalProofs").doc(proofId), proof);
      const completed: CompletedApproval = {
        purpose: "approval", status: "completed", accountId: operation.accountId, holderRound: operation.holderRound,
        claimId: operation.claimId, round: operation.round, stage: operation.stage, mode: operation.mode,
        approvedAt: Timestamp.fromMillis(record.at.toMillis()), expiresAt: Timestamp.fromMillis(record.at.toMillis() + 86_400_000),
      };
      tx.set(approvalOperationRef(id), completed);
      if (operation.mode === "outage") tx.update(signatureSettingsRef(), { unsignedApprovals: FieldValue.increment(1) });
      writeAudit(tx, { action: "claim.approval_proof", actor: { accountId: session.accountId, authUid: session.uid },
        target: `claims/${operation.claimId}`, details: { ...evidence, proofId, stage: operation.stage, round: operation.round, restoreNo: operation.restoreNo } });
    },
  };
}
