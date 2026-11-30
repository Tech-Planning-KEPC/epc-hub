// Deposit completion: claimant link (confirmDeposit, getDepositInfo) and finance proxy (financeConfirmDeposit).
// Design 5.7, 6.4 (예외: 이전 요청이 새 수표에 적용되지 않게), 6.7 "디파짓 완료", 8.1, 8.2, 10.3.
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, now } from "../lib/firebase";
import { fail, invalid, notFound, precondition } from "../lib/errors";
import { actorOf, clientIp, recheckStaffInTx, requireStaff } from "../lib/session";
import { verifyToken, type TokenPayload } from "../lib/links";
import { hitLimits } from "../lib/rateLimit";
import { enqueueMail } from "../lib/mailEvents";
import { LIMITS } from "../shared/constants";
import type { Actor, Claim } from "../shared/types";
import { addClaimEvent, checkNumberRef, claimRef, MIN_REASON, millis, paymentRef, type PaymentDoc } from "./common";

interface DepositToken extends TokenPayload {
  c: string;
  v: number;
  pay: string;
}

/** Links of a claim are refused 180 days after the claim ended (10.3). */
const ENDED_LINK_DAYS = 180;

function parseDepositToken(token: string): DepositToken {
  const t = verifyToken<DepositToken>(token, "deposit");
  if (!t || typeof t.c !== "string" || typeof t.pay !== "string" || typeof t.v !== "number") {
    fail("permission-denied", "link_invalid");
  }
  return t;
}

/** Reads the payment and the claim named in the token and checks the token still applies. */
async function loadForToken(t: DepositToken, tx?: Transaction) {
  const pRef = paymentRef(t.pay);
  const cRef = claimRef(t.c);
  const [pSnap, cSnap] = tx ? await tx.getAll(pRef, cRef) : await db.getAll(pRef, cRef);
  if (!pSnap.exists || !cSnap.exists) fail("permission-denied", "link_invalid");
  const p = pSnap.data() as PaymentDoc;
  const c = cSnap.data() as Claim;
  // The mail module mints v = claim.linkVersion ?? 0 for any claim of the payment (mail/mintLinks.ts).
  if (!p.claimIds.includes(t.c) || (c.linkVersion ?? 0) !== t.v) fail("permission-denied", "link_invalid");
  // Only a claim that really ended (deposited or cancelled) starts the 180-day expiry; a restored claim may carry an old closedAt.
  const ended = c.status === "deposited" || c.status === "cancelled";
  const endedAt = ended ? (millis(c.closedAt ?? null) ?? (p.deposited ? millis(p.deposited.at) : null)) : null;
  if (endedAt && Date.now() - endedAt > ENDED_LINK_DAYS * 86400_000) fail("permission-denied", "link_invalid");
  return { p, c };
}

const tokenSchema = z.object({ token: z.string().min(10).max(4096) });

async function limitByIp(req: Parameters<typeof clientIp>[0]) {
  await hitLimits([{ key: `deposit:ip:${clientIp(req)}`, max: 60, windowSeconds: 3600 }]);
}

/** Read-only view for the claimant deposit page. Opening the link changes nothing (8.1). */
export const getDepositInfoDef = defineCallable({ schema: tokenSchema }, async (data, req) => {
  await limitByIp(req);
  const t = parseDepositToken(data.token);
  const { p } = await loadForToken(t);
  const claimSnaps = await db.getAll(...p.claimIds.map(claimRef));
  return {
    status: p.status,
    checkNumber: p.checkNumber,
    totalCents: p.totalCents,
    issuedDate: p.issuedDate,
    sentOn: p.sentOn,
    payeeName: p.payee.nameEn,
    delivery: p.payee.delivery,
    depositedAt: p.deposited ? millis(p.deposited.at) : null,
    blocksNewClaimsFrom: p.blocksNewClaimsFrom,
    claims: claimSnaps.map((s) => {
      const c = s.data() as Claim | undefined;
      return { claimNo: c?.claimNo ?? "", departmentName: c?.departmentName ?? "", totalCents: c?.totalCents ?? 0 };
    }),
  };
});

/**
 * Shared deposit transition for one payment (claimant or finance). Reads must already be done by the caller:
 * pass the payment doc and the claim snapshots. Writes payment, check number, claims, events, mail.
 */
function commitDeposited(
  tx: Transaction,
  paymentId: string,
  p: PaymentDoc,
  claims: Claim[],
  by: "claimant" | (Actor & { memo: string }),
) {
  const at = now();
  tx.update(paymentRef(paymentId), { status: "deposited", deposited: { by, at }, nextReminderOn: null });
  tx.set(checkNumberRef(p.checkNumber), { status: "deposited" }, { merge: true });
  claims.forEach((c, i) => {
    const id = p.claimIds[i];
    // deposited ends the claim: closedAt starts the 180-day link expiry (10.3).
    tx.update(claimRef(id), {
      status: "deposited",
      closedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    addClaimEvent(tx, id, {
      type: "deposited",
      round: c.round,
      stage: null,
      actor: by === "claimant" ? "claimant" : { accountId: by.accountId, authUid: by.authUid, holderRound: by.holderRound, holderName: by.holderName },
      reason: by === "claimant" ? null : by.memo,
      fromStatus: "check_sent",
      toStatus: "deposited",
      at: FieldValue.serverTimestamp(),
    });
  });
  enqueueMail(tx, {
    type: "deposited",
    claimId: p.claimIds[0],
    paymentId,
    to: [{ kind: "claimant", email: claims[0].claimant.email }],
    data: { checkNumber: p.checkNumber, claimNos: p.claimNos },
  });
}

/** Payment still sent and every bundled claim points to it in check_sent (6.4). */
async function readBundledClaims(tx: Transaction, p: PaymentDoc, paymentId: string): Promise<Claim[]> {
  const snaps = await tx.getAll(...p.claimIds.map(claimRef));
  const claims = snaps.map((s) => s.data() as Claim | undefined);
  if (claims.some((c) => !c || c.paymentId !== paymentId || c.status !== "check_sent")) {
    precondition("payment_mismatch");
  }
  return claims as Claim[];
}

/** Claimant presses [디파짓 완료] (POST via callable). Repeating after success returns alreadyDone. */
export const confirmDepositDef = defineCallable({ schema: tokenSchema }, async (data, req) => {
  await limitByIp(req);
  const t = parseDepositToken(data.token);
  return db.runTransaction(async (tx) => {
    const { p } = await loadForToken(t, tx);
    if (p.status === "void") precondition("payment_void");
    if (p.status === "deposited") return { status: "deposited" as const, alreadyDone: true };
    const claims = await readBundledClaims(tx, p, t.pay);
    commitDeposited(tx, t.pay, p, claims, "claimant");
    return { status: "deposited" as const, alreadyDone: false };
  });
});

const financeSchema = z.object({
  paymentId: z.string().min(1).max(100),
  memo: z.string().max(LIMITS.reasonMaxLen),
});

/** Finance proxy completion, only after confirming the check cleared at the bank (6.4, 8.2). Memo required. */
export const financeConfirmDepositDef = defineCallable({ schema: financeSchema }, async (data, req) => {
  const session = await requireStaff(req, { types: ["finance"] });
  const memo = data.memo.trim();
  if (memo.length < MIN_REASON) invalid("memo_required");
  return db.runTransaction(async (tx) => {
    const user = await recheckStaffInTx(tx, session);
    const pSnap = await tx.get(paymentRef(data.paymentId));
    if (!pSnap.exists) notFound("payment_not_found");
    const p = pSnap.data() as PaymentDoc;
    if (p.status !== "sent") precondition("payment_not_sent");
    const claims = await readBundledClaims(tx, p, data.paymentId);
    commitDeposited(tx, data.paymentId, p, claims, { ...actorOf(session, user), memo });
    return { status: "deposited" as const };
  });
});
