// Read helpers for the finance payments screen (design.md 8.2 수표 발송 대기 목록, 디파짓 대기 목록).
// Screens read through these callables so contact addresses are only returned to finance (10.2, 10.4).
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { db } from "../lib/firebase";
import { requireStaff } from "../lib/session";
import { addDays, pacificDate } from "../shared/time";
import type { Claim, ClaimContact } from "../shared/types";
import { bundleKey, contactRef, formatAddress, millis, type PaymentDoc } from "./common";

export interface PendingClaimRow {
  claimId: string;
  claimNo: string;
  round: number;
  totalCents: number;
  committeeName: string;
  departmentName: string;
  claimantNameKo: string;
  submittedAt: number | null;
  /** A previous check of this claim was voided and recovery/stop payment is not yet recorded (6.4). */
  blockedByVoid: string[];
}

export interface PendingGroup {
  key: string;
  payeeNameEn: string;
  delivery: "pickup" | "mail";
  address: string;
  claimantEmail: string;
  totalCents: number;
  claims: PendingClaimRow[];
}

export const listCheckPendingClaimsDef = defineCallable({ schema: z.object({}) }, async (_data, req) => {
  await requireStaff(req, { types: ["finance"] });
  const [claimsSnap, voidSnap] = await Promise.all([
    db.collection("claims").where("status", "==", "check_pending").get(),
    db.collection("payments").where("void.physicalStatus", "==", "pending").get(),
  ]);
  const voidByClaim = new Map<string, string[]>();
  for (const d of voidSnap.docs) {
    if (d.get("status") !== "void") continue;
    for (const id of (d.get("claimIds") as string[]) ?? []) voidByClaim.set(id, [...(voidByClaim.get(id) ?? []), d.get("checkNumber")]);
  }
  const contacts = claimsSnap.empty ? [] : await db.getAll(...claimsSnap.docs.map((d) => contactRef(d.id)));
  const groups = new Map<string, PendingGroup>();
  claimsSnap.docs.forEach((d, i) => {
    const c = d.data() as Claim;
    const contact = contacts[i]?.data() as ClaimContact | undefined;
    const key = bundleKey(c, contact);
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        payeeNameEn: c.effectivePayee.nameEn,
        delivery: c.effectivePayee.delivery,
        address: c.effectivePayee.delivery === "mail" ? formatAddress(contact?.effectiveAddress) : "",
        claimantEmail: c.claimant.email,
        totalCents: 0,
        claims: [],
      };
      groups.set(key, g);
    }
    g.totalCents += c.totalCents;
    g.claims.push({
      claimId: d.id,
      claimNo: c.claimNo,
      round: c.round,
      totalCents: c.totalCents,
      committeeName: c.committeeName,
      departmentName: c.departmentName,
      claimantNameKo: c.claimant.nameKo,
      submittedAt: millis(c.submittedAt),
      blockedByVoid: voidByClaim.get(d.id) ?? [],
    });
  });
  const list = [...groups.values()];
  list.forEach((g) => g.claims.sort((a, b) => a.claimNo.localeCompare(b.claimNo)));
  list.sort((a, b) => a.payeeNameEn.localeCompare(b.payeeNameEn));
  return { groups: list };
});

export interface PaymentRow {
  paymentId: string;
  status: PaymentDoc["status"];
  checkNumber: string;
  claimIds: string[];
  claimNos: string[];
  payeeNameEn: string;
  delivery: "pickup" | "mail";
  address: string;
  claimantEmailKey: string;
  totalCents: number;
  issuedDate: string;
  sentOn: string;
  daysSinceSent: number;
  sentByName: string | null;
  memo: string;
  remindersSent: number;
  nextReminderOn: string | null;
  blocksNewClaimsFrom: string;
  overdue: boolean;
  deposited: { by: "claimant" | "finance"; byName: string | null; memo: string | null; at: number | null } | null;
  void: { reason: string; physicalStatus: string; byName: string | null; at: number | null } | null;
}

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400_000);

function toRow(id: string, p: PaymentDoc, today: string): PaymentRow {
  const dep = p.deposited;
  return {
    paymentId: id,
    status: p.status,
    checkNumber: p.checkNumber,
    claimIds: p.claimIds,
    claimNos: p.claimNos ?? [],
    payeeNameEn: p.payee.nameEn,
    delivery: p.payee.delivery,
    address: formatAddress(p.payee.mailingAddress),
    claimantEmailKey: p.claimantEmailKey,
    totalCents: p.totalCents,
    issuedDate: p.issuedDate,
    sentOn: p.sentOn,
    daysSinceSent: daysBetween(p.sentOn, today),
    sentByName: p.sentBy?.holderName ?? null,
    memo: p.memo ?? "",
    remindersSent: p.remindersSent ?? 0,
    nextReminderOn: p.nextReminderOn ?? null,
    blocksNewClaimsFrom: p.blocksNewClaimsFrom,
    overdue: p.status === "sent" && p.blocksNewClaimsFrom <= today,
    deposited: dep
      ? {
          by: dep.by === "claimant" ? "claimant" : "finance",
          byName: dep.by === "claimant" ? null : dep.by.holderName,
          memo: dep.by === "claimant" ? null : dep.by.memo,
          at: millis(dep.at),
        }
      : null,
    void: p.void
      ? { reason: p.void.reason, physicalStatus: p.void.physicalStatus, byName: p.void.by?.holderName ?? null, at: millis(p.void.at) }
      : null,
  };
}

/** Sent (all), plus deposited/void from the last `days` days, plus every void still awaiting physical status. */
export const listPaymentsDef = defineCallable(
  { schema: z.object({ days: z.number().int().min(1).max(400).optional() }) },
  async (data, req) => {
    await requireStaff(req, { types: ["finance"] });
    const today = pacificDate(new Date());
    const since = addDays(today, -(data.days ?? 90));
    const [sent, recent, voidPending] = await Promise.all([
      db.collection("payments").where("status", "==", "sent").get(),
      db.collection("payments").where("sentOn", ">=", since).get(),
      db.collection("payments").where("void.physicalStatus", "==", "pending").get(),
    ]);
    const rows = new Map<string, PaymentRow>();
    for (const d of [...sent.docs, ...recent.docs, ...voidPending.docs]) {
      if (!rows.has(d.id)) rows.set(d.id, toRow(d.id, d.data() as PaymentDoc, today));
    }
    const list = [...rows.values()].sort((a, b) => b.sentOn.localeCompare(a.sentOn) || b.checkNumber.localeCompare(a.checkNumber));
    return { today, payments: list };
  },
);
