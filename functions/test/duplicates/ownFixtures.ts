// Fixtures for the own-claim duplicate tests (design 6.10, 8.2): claims of a given email key with reservations,
// verified drafts, the feature gate, and staff requests.
import { db, Timestamp } from "../../src/lib/firebase";
import { metaKeyOf, memberIdOf } from "../../src/duplicates/keys";
import { newDraftDoc, draftRef } from "../../src/claimant/drafts";
import { anonToken, fakeRequest } from "../helpers";
import { reserve, seedClaim, type R } from "./fixtures";
import { prepareReservations } from "../../src/duplicates/reserve";
import { toReservation } from "./fixtures";
import type { Claim } from "../../src/shared/types";

export const gateOn = () => db.doc("settings/features").set({ ownDuplicateCheck: true });
export const gateOff = () => db.doc("settings/features").set({ ownDuplicateCheck: false });

/** Seed a claim doc for `email` and reserve its receipts with the email key on the members (as submit does). */
export async function ownClaim(
  claimId: string,
  email: string,
  receipts: R[],
  opts: { status?: Claim["status"]; claimNo?: string; submittedAt?: Timestamp; round?: number } = {},
) {
  // Same info as an earlier claim needs an exception reason (6.8 ②); fixtures always carry one.
  receipts = receipts.map((r) => ({ ...r, exception: r.exception ?? "테스트용 다른 거래 사유입니다" }));
  await seedClaim(claimId, receipts, { status: opts.status ?? "dept_review", round: opts.round });
  await db.doc(`claims/${claimId}`).update({
    claimantEmailKey: email,
    claimNo: opts.claimNo ?? `2026-${claimId}`,
    submittedAt: opts.submittedAt ?? Timestamp.now(),
    firstSubmittedAt: opts.submittedAt ?? Timestamp.now(),
  });
  await db.runTransaction(async (tx) => {
    const p = await prepareReservations(tx, {
      claimId,
      round: opts.round ?? 1,
      receipts: receipts.map(toReservation),
      mode: "submit",
      claimantEmailKey: email,
    });
    // Other people's / own earlier claims may already hold the same info: these fixtures register regardless.
    if (p.ok) p.commit(tx);
    else throw new Error(`reserve conflict for ${claimId}: ${JSON.stringify(p.conflicts)}`);
  });
}

/** Write a member directly (bulk fixtures for budget tests). */
export function memberDoc(claimId: string, receiptId: string, date: string, amount: number, merchantNorm: string | null, email: string, at: number) {
  return {
    ref: db.doc(`receiptMetaKeys/${metaKeyOf(date, amount)}/members/${memberIdOf(claimId, receiptId)}`),
    data: {
      kind: "meta",
      claimId,
      receiptId,
      receiptDate: date,
      amountCents: amount,
      merchantNorm: merchantNorm ?? "NONE",
      merchantKey: merchantNorm ? "m_x" : "none",
      status: "active",
      exception: true,
      round: 1,
      fileIds: [`f_${claimId}_${receiptId}`],
      claimantEmailKey: email,
      registeredAt: Timestamp.fromMillis(at),
      releasedAt: null,
    },
  };
}

/** Commit many writes in batches of 400. */
export async function writeAll(items: { ref: FirebaseFirestore.DocumentReference; data: object }[]) {
  for (let i = 0; i < items.length; i += 400) {
    const b = db.batch();
    items.slice(i, i + 400).forEach((x) => b.set(x.ref, x.data));
    await b.commit();
  }
}

/** A minimal claim doc (no files) whose entries cover the given receipts. */
export function bareClaim(claimId: string, email: string, entries: { receiptId: string; date: string; amount: number; merchant: string | null }[], status: Claim["status"] = "dept_review") {
  return {
    ref: db.doc(`claims/${claimId}`),
    data: {
      claimNo: `2026-${claimId}`,
      status,
      round: 1,
      claimantEmailKey: email,
      committeeName: "전도위원회",
      departmentName: "새생명전도부",
      entries: entries.map((e) => ({
        receiptId: e.receiptId,
        receiptDate: e.date,
        merchant: e.merchant,
        noMerchant: e.merchant === null,
        merchantKey: e.merchant ? e.merchant.toLowerCase() : null,
        receiptAmountCents: e.amount,
        fileIds: [`f_${claimId}_${e.receiptId}`],
        allocations: [],
        claimedCents: e.amount,
        partialReason: null,
        duplicateException: null,
      })),
      submittedAt: Timestamp.fromMillis(Date.UTC(2026, 9, 5, 18)),
      firstSubmittedAt: Timestamp.fromMillis(Date.UTC(2026, 9, 5, 18)),
    },
  };
}

/** An open, email-verified new-claim draft owned by `uid` (6.10: the server-stored email key is used). */
export async function verifiedDraft(uid: string, email: string, opts: { verified?: boolean; kind?: "new" | "revision"; claimId?: string } = {}) {
  const draftId = `d_${uid.replace(/[^A-Za-z0-9]/g, "")}_${Math.random().toString(36).slice(2, 10)}`;
  const verified = opts.verified ?? true;
  await draftRef(draftId).set(
    newDraftDoc(opts.kind ?? "new", uid, opts.claimId ?? `c_${Math.random().toString(36).slice(2, 12)}`, {
      email: verified ? email : null,
      emailKey: verified ? email.toLowerCase() : null,
      emailVerifiedAt: verified ? Timestamp.now() : null,
      emailVerifiedBy: verified ? "code" : null,
    }),
  );
  return draftId;
}

export const anonReq = <T>(data: T, uid = "anon-own") => fakeRequest(data, anonToken(uid));

export { reserve };
