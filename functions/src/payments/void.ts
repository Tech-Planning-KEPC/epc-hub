import { nextAssignmentVersion } from "../claims/common";
// Check void and physical-status recording (design.md 5.7, 6.4 예외, 6.7 "수표 무효", 8.2 수표 무효).
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, now } from "../lib/firebase";
import { invalid, notFound, precondition } from "../lib/errors";
import { actorOf, recheckStaffInTx, requireStaff } from "../lib/session";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { LIMITS } from "../shared/constants";
import type { Claim } from "../shared/types";
import { addClaimEvent, checkNumberRef, claimRef, financeRoleRef, MIN_REASON, paymentRef, type PaymentDoc } from "./common";

const PHYSICAL = ["recovered", "stop_payment_confirmed", "pending"] as const;

const voidSchema = z.object({
  paymentId: z.string().min(1).max(100),
  reason: z.string().max(LIMITS.reasonMaxLen),
  physicalStatus: z.enum(PHYSICAL),
});

export const voidPaymentDef = defineCallable({ schema: voidSchema }, async (data, req) => {
  const session = await requireStaff(req, { types: ["finance"] });
  const reason = data.reason.trim();
  if (reason.length < MIN_REASON) invalid("reason_too_short");
  return db.runTransaction(async (tx) => {
    const user = await recheckStaffInTx(tx, session);
    const pSnap = await tx.get(paymentRef(data.paymentId));
    if (!pSnap.exists) notFound("payment_not_found");
    const p = pSnap.data() as PaymentDoc;
    if (p.status !== "sent") precondition("payment_not_sent");
    const claimSnaps = await tx.getAll(...p.claimIds.map(claimRef));
    const roleSnap = await tx.get(financeRoleRef());
    const claims = claimSnaps.map((s) => s.data() as Claim | undefined);
    if (claims.some((c) => !c || c.paymentId !== data.paymentId || c.status !== "check_sent")) {
      precondition("payment_mismatch");
    }

    const actor = actorOf(session, user);
    const at = now();
    // Clearing nextReminderOn stops reminders; status "void" stops the new-claim block (6.4).
    tx.update(paymentRef(data.paymentId), {
      status: "void",
      nextReminderOn: null,
      void: { reason, physicalStatus: data.physicalStatus, by: actor, at },
    });
    // The number stays reserved forever (void numbers are never reused).
    tx.set(checkNumberRef(p.checkNumber), { status: "void" }, { merge: true });
    (claims as Claim[]).forEach((c, i) => {
      const id = p.claimIds[i];
      tx.update(claimRef(id), {
        status: "check_pending",
        paymentId: null,
        assignee: { stage: "finance", accountId: null, role: "finance", via: "normal", redirectedFrom: null, since: at },
        currentAssigneeIds: [],
        assignmentVersion: nextAssignmentVersion(c),
        updatedAt: FieldValue.serverTimestamp(),
      });
      addClaimEvent(tx, id, {
        type: "payment_void",
        round: c.round,
        stage: "finance",
        actor,
        reason,
        fromStatus: "check_sent",
        toStatus: "check_pending",
        at: FieldValue.serverTimestamp(),
      });
    });
    const openWork = Number(roleSnap.get("openWork") ?? 0);
    tx.set(financeRoleRef(), { openWork: openWork + p.claimIds.length }, { merge: true });
    enqueueMail(tx, {
      type: "payment_void",
      claimId: p.claimIds[0],
      paymentId: data.paymentId,
      to: [{ kind: "claimant", email: (claims[0] as Claim).claimant.email }],
      data: { checkNumber: p.checkNumber, claimNos: p.claimNos, reason },
    });
    writeAudit(tx, {
      action: "payment.void",
      actor: { accountId: session.accountId, authUid: session.uid },
      target: `payments/${data.paymentId}`,
      reason,
      details: { checkNumber: p.checkNumber, physicalStatus: data.physicalStatus, claimIds: p.claimIds },
    });
    return { status: "void" as const };
  });
});

const physicalSchema = z.object({
  paymentId: z.string().min(1).max(100),
  physicalStatus: z.enum(["recovered", "stop_payment_confirmed"]),
  memo: z.string().max(LIMITS.reasonMaxLen).optional(),
});

/** Record that a voided check was recovered or a stop payment was confirmed; this unblocks re-sending (6.4). */
export const recordVoidPhysicalStatusDef = defineCallable({ schema: physicalSchema }, async (data, req) => {
  const session = await requireStaff(req, { types: ["finance"] });
  return db.runTransaction(async (tx) => {
    const user = await recheckStaffInTx(tx, session);
    const pSnap = await tx.get(paymentRef(data.paymentId));
    if (!pSnap.exists) notFound("payment_not_found");
    const p = pSnap.data() as PaymentDoc;
    if (p.status !== "void" || !p.void) precondition("payment_not_void");
    if (p.void.physicalStatus === data.physicalStatus) return { physicalStatus: data.physicalStatus, unchanged: true };
    if (p.void.physicalStatus !== "pending") precondition("physical_status_already_recorded");
    const memo = (data.memo ?? "").trim();
    tx.update(paymentRef(data.paymentId), {
      "void.physicalStatus": data.physicalStatus,
      "void.physicalRecordedBy": actorOf(session, user),
      "void.physicalRecordedAt": now(),
      "void.physicalMemo": memo || null,
    });
    writeAudit(tx, {
      action: "payment.void_physical_status",
      actor: { accountId: session.accountId, authUid: session.uid },
      target: `payments/${data.paymentId}`,
      reason: memo || null,
      details: { checkNumber: p.checkNumber, from: "pending", to: data.physicalStatus },
    });
    return { physicalStatus: data.physicalStatus, unchanged: false };
  });
});
