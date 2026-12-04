import { nextAssignmentVersion } from "../claims/common";
// sendPayment: bundle check_pending claims into one check (design.md 5.7, 6.4, 6.7 "수표 발송", 8.2).
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, now } from "../lib/firebase";
import { invalid, notFound, precondition } from "../lib/errors";
import { actorOf, recheckStaffInTx, requireStaff } from "../lib/session";
import { sha256Hex } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { getAppSettings } from "../lib/settings";
import { addDays, isValidDateString, pacificDate } from "../shared/time";
import { LIMITS } from "../shared/constants";
import type { Claim, ClaimContact } from "../shared/types";
import {
  addClaimEvent,
  bundleKey,
  checkNumberRef,
  claimRef,
  contactRef,
  financeRoleRef,
  normalizeCheckNumber,
  paymentRef,
  type PaymentDoc,
} from "./common";

export const MAX_CLAIMS_PER_CHECK = 20;

const schema = z.object({
  idempotencyKey: z.string().min(8).max(100),
  claimIds: z.array(z.string().min(1).max(100)).min(1).max(MAX_CLAIMS_PER_CHECK),
  checkNumber: z.string().min(1).max(30),
  issuedDate: z.string(),
  confirmedTotalCents: z.number().int().positive(),
  memo: z.string().max(LIMITS.reasonMaxLen).optional(),
});

/** Payment id is derived from the screen's request key so a retried request maps to the same document (6.4). */
export const paymentIdFor = (idempotencyKey: string) => `pay_${sha256Hex(`sendPayment:${idempotencyKey}`).slice(0, 24)}`;

export const sendPaymentDef = defineCallable({ schema }, async (data, req) => {
  const session = await requireStaff(req, { types: ["finance"] });
  const checkNumber = normalizeCheckNumber(data.checkNumber);
  if (!checkNumber) invalid("check_number_invalid");
  const claimIds = [...new Set(data.claimIds)];
  if (claimIds.length !== data.claimIds.length) invalid("duplicate_claim_ids");
  const today = pacificDate(new Date());
  // Issued date is what is written on the check; allow a modest window around today (design leaves it open).
  if (!isValidDateString(data.issuedDate) || data.issuedDate < addDays(today, -30) || data.issuedDate > addDays(today, 30)) {
    invalid("issued_date_invalid");
  }
  const memo = (data.memo ?? "").trim();
  const { deposit } = await getAppSettings();
  const paymentId = paymentIdFor(data.idempotencyKey);

  return db.runTransaction(async (tx) => {
    const user = await recheckStaffInTx(tx, session);

    const paySnap = await tx.get(paymentRef(paymentId));
    if (paySnap.exists) {
      const p = paySnap.data() as PaymentDoc;
      const same = p.idempotencyKey === data.idempotencyKey && [...p.claimIds].sort().join() === [...claimIds].sort().join();
      if (!same) precondition("idempotency_conflict");
      return { paymentId, checkNumber: p.checkNumber, totalCents: p.totalCents, replayed: true };
    }

    const checkSnap = await tx.get(checkNumberRef(checkNumber));
    if (checkSnap.exists) precondition("check_number_used");

    const claimSnaps = await tx.getAll(...claimIds.map(claimRef));
    const contactSnaps = await tx.getAll(...claimIds.map(contactRef));
    // Previous payments of these claims, to enforce the void physical-status rule (6.4 무효 뒤 재발송 조건).
    const prevSnaps = await Promise.all(
      claimIds.map((id) => tx.get(db.collection("payments").where("claimIds", "array-contains", id))),
    );
    const roleSnap = await tx.get(financeRoleRef());

    const claims = claimSnaps.map((s) => {
      if (!s.exists) notFound("claim_not_found");
      const c = s.data() as Claim;
      if (c.status !== "check_pending" || c.paymentId) precondition("claim_not_pending", undefined, { claimId: s.id });
      return c;
    });
    const contacts = contactSnaps.map((s) => s.data() as ClaimContact | undefined);

    const keys = new Set(claims.map((c, i) => bundleKey(c, contacts[i])));
    if (keys.size !== 1) precondition("bundle_mismatch");

    const blockingVoids = new Set<string>();
    for (const qs of prevSnaps) {
      for (const d of qs.docs) {
        if (d.get("status") === "void" && d.get("void.physicalStatus") === "pending") blockingVoids.add(d.id);
      }
    }
    if (blockingVoids.size > 0) {
      precondition("void_physical_pending", undefined, {
        paymentIds: [...blockingVoids].sort(),
      });
    }

    const totalCents = claims.reduce((s, c) => s + c.totalCents, 0);
    if (data.confirmedTotalCents !== totalCents) invalid("amount_mismatch");

    // ---- writes ----
    const first = claims[0];
    const actor = actorOf(session, user);
    const at = now();
    const firstOn = addDays(today, deposit.firstReminderDays);
    const doc: PaymentDoc = {
      checkNumber,
      idempotencyKey: data.idempotencyKey,
      status: "sent",
      claimIds,
      claimNos: claims.map((c) => c.claimNo),
      payee: {
        nameEn: first.effectivePayee.nameEn,
        delivery: first.effectivePayee.delivery,
        mailingAddress: first.effectivePayee.delivery === "mail" ? (contacts[0]?.effectiveAddress ?? null) : null,
      },
      claimantEmailKey: first.claimantEmailKey,
      totalCents,
      issuedDate: data.issuedDate,
      memo,
      sentBy: actor,
      sentAt: at,
      sentOn: today,
      reminderSchedule: { firstOn, everyDays: deposit.everyDays },
      nextReminderOn: firstOn,
      remindersSent: 0,
      blocksNewClaimsFrom: addDays(today, deposit.blockAfterDays),
      deposited: null,
      void: null,
    };
    tx.create(paymentRef(paymentId), doc);
    tx.create(checkNumberRef(checkNumber), { paymentId, status: "sent", createdAt: at });

    claims.forEach((c, i) => {
      tx.update(claimRef(claimIds[i]), {
        status: "check_sent",
        paymentId,
        assignee: null,
        currentAssigneeIds: [],
        assignmentVersion: nextAssignmentVersion(c),
        updatedAt: FieldValue.serverTimestamp(),
      });
      addClaimEvent(tx, claimIds[i], {
        type: "check_sent",
        round: c.round,
        stage: "finance",
        actor,
        reason: null,
        fromStatus: "check_pending",
        toStatus: "check_sent",
        at: FieldValue.serverTimestamp(),
      });
    });

    // roles/finance is read and written in the same tx to serialize with finance account changes (6.7).
    const openWork = Number(roleSnap.get("openWork") ?? 0);
    tx.set(financeRoleRef(), { openWork: openWork - claims.length }, { merge: true });

    enqueueMail(tx, {
      type: "check_sent",
      claimId: claimIds[0],
      paymentId,
      to: [{ kind: "claimant", email: first.claimant.email }],
      data: { checkNumber, totalCents, claimNos: doc.claimNos, delivery: doc.payee.delivery },
    });

    return { paymentId, checkNumber, totalCents, replayed: false };
  });
});
