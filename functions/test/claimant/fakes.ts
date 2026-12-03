// Test doubles for contracts owned by other modules (routing, reserve, eligibility). They keep the same
// read-then-commit transaction shape so the claimant module's transaction ordering is exercised for real.
// The reserve fake is a tiny Firestore-backed version (hash + date_amount docs) so concurrent submits contend.
import type { Transaction } from "firebase-admin/firestore";
import { db, Timestamp } from "../../src/lib/firebase";
import { incOpen } from "../../src/claims/common";
import type { ReceiptForReservation, ReservationConflict } from "../../src/duplicates/reserve";

export const fake = {
  blocked: false,
  departmentOk: true,
  reserveCalls: [] as { claimId: string; round: number; mode: string; receipts: ReceiptForReservation[] }[],
  releaseCalls: [] as string[],
  scanCalls: [] as { claimId: string; round: number }[],
  routingCalls: [] as { departmentCode: string; isResubmit: boolean; round: number }[],
  reset() {
    this.blocked = false;
    this.departmentOk = true;
    this.reserveCalls = [];
    this.releaseCalls = [];
    this.scanCalls = [];
    this.routingCalls = [];
  },
};

export const routingModule = {
  async prepareDeptAssignment(tx: Transaction, args: { committeeCode: string; departmentCode: string }) {
    const dept = (await tx.get(db.doc(`departments/${args.departmentCode}`))).data();
    const leader = dept?.leaderId ?? "unknown-leader";
    return {
      departmentOk: fake.departmentOk,
      commit(tx: Transaction, ctx: { round: number; isResubmit: boolean; previousAssigneeId?: string | null }) {
        if (ctx.previousAssigneeId !== leader) incOpen(tx, ctx.previousAssigneeId, -1);
        fake.routingCalls.push({ departmentCode: args.departmentCode, isResubmit: ctx.isResubmit, round: ctx.round });
        return {
          assignee: { stage: "dept", accountId: leader, role: null, via: "normal", redirectedFrom: null, since: Timestamp.now() },
          currentAssigneeIds: [leader],
          viewerIds: [leader, `${args.committeeCode}-chair`],
        };
      },
    };
  },
};

const metaId = (r: ReceiptForReservation) => `${r.receiptDate}_${r.receiptAmountCents}`;

export const reserveModule = {
  async prepareReservations(
    tx: Transaction,
    args: { claimId: string; round: number; receipts: ReceiptForReservation[]; mode: "submit" | "resubmit" | "restore" },
  ) {
    fake.reserveCalls.push({ claimId: args.claimId, round: args.round, mode: args.mode, receipts: args.receipts });
    const conflicts: ReservationConflict[] = [];
    const hashRefs = args.receipts.flatMap((r) => r.files.map((f) => ({ r, ref: db.doc(`fakeHashes/${f.originalSha256}`) })));
    const metaRefs = args.receipts.map((r) => ({ r, ref: db.doc(`fakeMeta/${metaId(r)}`) }));
    const hashSnaps = await Promise.all(hashRefs.map((h) => tx.get(h.ref)));
    const metaSnaps = await Promise.all(metaRefs.map((m) => tx.get(m.ref)));
    hashSnaps.forEach((s, i) => {
      if (s.exists && s.data()!.claimId !== args.claimId) conflicts.push({ receiptId: hashRefs[i].r.receiptId, kind: "same_file" });
    });
    metaSnaps.forEach((s, i) => {
      const r = metaRefs[i].r;
      const others = ((s.data()?.members ?? []) as { claimId: string; merchantKey: string | null }[]).filter(
        (m) => m.claimId !== args.claimId && (m.merchantKey === null || r.merchantKey === null || m.merchantKey === r.merchantKey),
      );
      if (others.length && !r.exceptionReason) conflicts.push({ receiptId: r.receiptId, kind: "same_info" });
    });
    return {
      ok: conflicts.length === 0,
      conflicts,
      warnings: args.receipts
        .filter((r) => r.exceptionReason)
        .map((r) => ({ receiptId: r.receiptId, kind: "override" as const, reason: r.exceptionReason! })),
      commit(t: Transaction) {
        hashRefs.forEach((h) => t.set(h.ref, { claimId: args.claimId }));
        metaRefs.forEach((m, i) => {
          const members = ((metaSnaps[i].data()?.members ?? []) as { claimId: string }[]).filter((x) => x.claimId !== args.claimId);
          t.set(m.ref, { members: [...members, { claimId: args.claimId, merchantKey: m.r.merchantKey }] });
        });
      },
    };
  },
  async prepareRelease(_tx: Transaction, args: { claimId: string }) {
    return {
      commit() {
        fake.releaseCalls.push(args.claimId);
      },
    };
  },
  async enqueueDuplicateScan(claimId: string, round: number) {
    fake.scanCalls.push({ claimId, round });
  },
  async checkFinanceApprovable() {
    return { ok: true as const };
  },
};

export const eligibilityModule = {
  async isClaimantBlocked(_emailKey: string, _today: string, _tx?: Transaction) {
    return { blocked: fake.blocked, paymentIds: fake.blocked ? ["pay_1"] : [] };
  },
};
