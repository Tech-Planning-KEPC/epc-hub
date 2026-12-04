import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { claimRef, roundRef } from "../claims/common";
import { defineCallable } from "../lib/callable";
import { db } from "../lib/firebase";
import { recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { writeAudit } from "../lib/audit";
import { sha256Hex } from "../lib/links";
import { LIMITS } from "../shared/constants";
import type { Claim, ClaimEvent, ClaimRound, UserAccount } from "../shared/types";
import { approvalProofId, isSavedSignatureRestoreBlocked, signatureStageSchema, type ApprovalProof, type SignatureStage } from "./approval";
import { proofHolderState, signatureRestoreHold } from "./lifecycle";
import { signatureCallableOptions } from "./mode";

const unavailable = { status: "unavailable" } as const;
interface ApprovalVersion {
  approvals: Claim["approvals"];
  rejection: Claim["rejection"];
  viewerIds: string[];
  currentChairId: string | null;
}

async function loadApprovalVersion(tx: Transaction, claimId: string, round: number, restoreNo: number): Promise<ApprovalVersion | null> {
  const claim = (await tx.get(claimRef(claimId))).data() as Claim | undefined;
  if (!claim || round > claim.round) return null;
  if (claim.round === round && (claim.restoreNo ?? 0) === restoreNo) {
    return {
      approvals: claim.approvals, rejection: claim.rejection,
      viewerIds: [...(claim.viewerIds ?? []), ...(claim.currentAssigneeIds ?? [])],
      currentChairId: claim.status === "chair_review" && claim.assignee?.stage === "chair" && claim.assignee.role !== "admin_queue" ? claim.assignee.accountId : null,
    };
  }
  if (round < claim.round) {
    const snapshot = (await tx.get(roundRef(claimId, round))).data() as ClaimRound | undefined;
    if (snapshot && (snapshot.restoreNo ?? 0) === restoreNo) {
      return { approvals: snapshot.approvals, rejection: snapshot.rejection, viewerIds: snapshot.viewerIds ?? [], currentChairId: null };
    }
  }
  const events = await tx.get(claimRef(claimId).collection("events").where("round", "==", round));
  const versions = events.docs.map((doc) => doc.data() as ClaimEvent);
  const archived = versions.find((event) => event.type === "restored" && event.details?.restoreNo === restoreNo)?.details;
  if (!archived || !Array.isArray(archived.viewerIds) || !archived.approvals) return null;
  return {
    approvals: archived.approvals as Claim["approvals"], rejection: (archived.rejection ?? null) as Claim["rejection"],
    viewerIds: archived.viewerIds as string[], currentChairId: null,
  };
}

function canViewVersion(version: ApprovalVersion, session: StaffSession) {
  return version.viewerIds.includes(session.accountId) || session.accountType === "admin" || session.accountType === "finance";
}

function isSameVersionProof(proof: ApprovalProof, approval: Claim["approvals"][SignatureStage]) {
  return !!approval?.signatureEvidence && proof.accountId === approval.accountId && proof.holderRound === approval.holderRound &&
    proof.mode === approval.signatureEvidence.mode && proof.generation === approval.signatureEvidence.generation && proof.outageId === approval.signatureEvidence.outageId;
}

function mayReadMaterial(version: ApprovalVersion, stage: SignatureStage, session: StaffSession, user: UserAccount, restoreNo: number) {
  const approval = version.approvals?.[stage];
  if (!approval) return false;
  if (approval.accountId === session.accountId && approval.holderRound === user.holderRound) return true;
  const chairApproval = version.approvals.chair;
  if (session.accountType === "finance") return !!chairApproval;
  if (stage !== "dept" || (session.accountType !== "chair" && session.accountType !== "dept")) return false;
  if (version.currentChairId === session.accountId) return true;
  if (chairApproval?.accountId === session.accountId && chairApproval.holderRound === user.holderRound) return true;
  const rejection = version.rejection;
  return rejection?.stage === "chair" && rejection.chairProofAccess === true && rejection.restoreNo === restoreNo &&
    rejection.accountId === session.accountId && rejection.holderRound === user.holderRound;
}

export const getClaimApprovalProofsDef = defineCallable({ schema: z.object({
  claimId: z.string().min(1).max(128), round: z.number().int().min(1).max(LIMITS.maxRounds), restoreNo: z.number().int().nonnegative(),
  stage: signatureStageSchema, kind: z.enum(["status", "image", "contact"]),
}), options: signatureCallableOptions }, async (data, req) => {
  req.rawRequest?.res?.set("Cache-Control", "private, no-store");
  const session = await requireStaff(req);
  if (signatureRestoreHold()) return unavailable;
  const selected = await db.runTransaction(async (tx) => {
    const [user, version] = await Promise.all([recheckStaffInTx(tx, session), loadApprovalVersion(tx, data.claimId, data.round, data.restoreNo)]);
    if (!version || !canViewVersion(version, session)) return null;
    const approval = version.approvals?.[data.stage];
    if (!approval) return null;
    const evidence = approval.signatureEvidence;
    if (!evidence) return data.kind === "status" ? { status: "legacy" as const, allowed: false } : null;
    const expectedId = approvalProofId(data.round, data.restoreNo, data.stage);
    const holderState = await proofHolderState(tx, approval.accountId, approval.holderRound);
    const wasOutage = evidence.mode === "outage";
    const status = holderState === "revoked" ? "deleted" as const : wasOutage ? "outage" as const : "signed" as const;
    const allowed = holderState === "active" && mayReadMaterial(version, data.stage, session, user, data.restoreNo);
    if (data.kind === "status") return { status, wasOutage, allowed };
    if (!allowed || (wasOutage && data.kind === "image")) return null;
    const proof = (await tx.get(claimRef(data.claimId).collection("approvalProofs").doc(expectedId))).data() as ApprovalProof | undefined;
    if (!proof || !isSameVersionProof(proof, approval) || proof.stage !== data.stage || proof.round !== data.round || proof.restoreNo !== data.restoreNo ||
      (proof.sourceId && await isSavedSignatureRestoreBlocked(tx, proof.accountId, proof.holderRound, proof.sourceId))) return null;
    if (data.kind === "image" && (!Buffer.isBuffer(proof.png) || proof.hash !== sha256Hex(proof.png))) return null;
    writeAudit(tx, { action: "claim.approval_proof_read", actor: { accountId: session.accountId, authUid: session.uid }, target: `claims/${data.claimId}`,
      details: { round: data.round, restoreNo: data.restoreNo, stage: data.stage, kind: data.kind } });
    return { status, wasOutage, allowed, proof };
  });
  if (!selected || signatureRestoreHold()) return unavailable;
  if (!("proof" in selected) || !selected.proof) return selected;
  const { proof, status, allowed, wasOutage } = selected;
  // Recheck caller and evidence holder right before returning data, including retirement that happened after the read.
  await requireStaff(req);
  const active = await db.runTransaction(async (tx) => {
    const [user, version] = await Promise.all([recheckStaffInTx(tx, session), loadApprovalVersion(tx, data.claimId, data.round, data.restoreNo)]);
    if (!version || !canViewVersion(version, session) || !isSameVersionProof(proof, version.approvals[data.stage]) ||
      !mayReadMaterial(version, data.stage, session, user, data.restoreNo)) return false;
    const state = await proofHolderState(tx, proof.accountId, proof.holderRound);
    return state === "active" && (!proof.sourceId || !await isSavedSignatureRestoreBlocked(tx, proof.accountId, proof.holderRound, proof.sourceId));
  });
  if (!active || signatureRestoreHold()) return unavailable;
  return data.kind === "image" ? { status, wasOutage, allowed, pngBase64: proof.png!.toString("base64") }
    : { status, wasOutage, allowed, contact: proof.contact };
});
