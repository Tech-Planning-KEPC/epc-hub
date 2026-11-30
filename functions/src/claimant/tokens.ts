// Claimant link tokens (design.md 10.3 청구자용 링크). Payload: { p, c: claimId, v: linkVersion, r: round, pay, exp }.
import type { Transaction } from "firebase-admin/firestore";
import { LINK_TTL_DAYS } from "../shared/constants";
import type { Claim } from "../shared/types";
import { db } from "../lib/firebase";
import { denied, notFound, precondition } from "../lib/errors";
import { expIn, signToken, verifyToken, type ClaimLinkPurpose, type TokenPayload } from "../lib/links";

export interface ClaimTokenPayload extends TokenPayload {
  c: string;
  v: number;
  r?: number;
  pay?: string;
}

/** 청구가 끝나고(완료·취소) 180일이 지나면 모든 용도의 링크를 거부한다. */
export const POST_COMPLETION_DAYS = 180;

export function parseClaimToken(token: string, purpose: ClaimLinkPurpose): ClaimTokenPayload {
  const p = verifyToken<ClaimTokenPayload>(token, purpose);
  if (!p || typeof p.c !== "string" || typeof p.v !== "number") denied("link_invalid");
  return p;
}

/** When the claim ended (deposited/cancelled). Uses cancelled.at, else closedAt/updatedAt for deposited claims. */
export function endedAtMs(c: Claim & { closedAt?: { toMillis(): number } }): number | null {
  if (c.status === "cancelled") return c.cancelled?.at?.toMillis() ?? c.updatedAt.toMillis();
  if (c.status === "deposited") return (c.closedAt ?? c.updatedAt).toMillis();
  return null;
}

/** Common checks: link version, round scope (edit/cancel), and the 180-day post-completion rule. */
export function checkClaimLink(c: Claim, p: ClaimTokenPayload, purpose: ClaimLinkPurpose) {
  if (p.v !== c.linkVersion) denied("link_revoked");
  const ended = endedAtMs(c);
  if (ended !== null && Date.now() > ended + POST_COMPLETION_DAYS * 86400_000) denied("link_expired");
  if ((purpose === "edit" || purpose === "cancel") && p.r !== c.round) precondition("link_round_mismatch");
}

export async function loadClaimByToken(token: string, purpose: ClaimLinkPurpose, tx?: Transaction) {
  const p = parseClaimToken(token, purpose);
  const ref = db.doc(`claims/${p.c}`);
  const snap = tx ? await tx.get(ref) : await ref.get();
  const claim = snap.data() as Claim | undefined;
  if (!claim) notFound("claim_not_found");
  checkClaimLink(claim, p, purpose);
  return { claimId: p.c, claim, payload: p };
}

/** Tokens for the buttons on the view screen (the view link's holder is the claimant's mailbox). */
export function mintClaimToken(claimId: string, c: Claim, purpose: ClaimLinkPurpose): string {
  const base = { p: purpose, c: claimId, v: c.linkVersion, exp: expIn(LINK_TTL_DAYS[purpose]) };
  if (purpose === "edit" || purpose === "cancel") return signToken({ ...base, r: c.round });
  if (purpose === "deposit") return signToken({ ...base, pay: c.paymentId ?? "" });
  return signToken(base);
}
