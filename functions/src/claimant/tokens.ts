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
  /** "list": minted by listMyClaims (1.16). Its exp (= list expiresAt) caps every follow-up token and receipt URL. */
  src?: "list";
}

/** 청구가 끝나고(완료·취소) 180일이 지나면 모든 용도의 링크를 거부한다. */
export const POST_COMPLETION_DAYS = 180;

export function parseClaimToken(token: string, purpose: ClaimLinkPurpose): ClaimTokenPayload {
  const p = verifyToken<ClaimTokenPayload>(token, purpose);
  if (!p || typeof p.c !== "string" || typeof p.v !== "number") denied("link_invalid");
  return p;
}

/**
 * Earliest end time that still counts as "recent" (10.3: 180 days after completion). The one server rule for both
 * the link checks below and the my-claims list query (closedAt >= this), so a claim is listed iff its links work.
 */
export const closedWindowStartMs = (nowMs = Date.now()) => nowMs - POST_COMPLETION_DAYS * 86400_000;

/**
 * When the claim ended (deposited/cancelled): closedAt (set by every close path and backfilled for old claims),
 * else cancelled.at, else updatedAt. Null while the claim is live.
 */
export function endedAtMs(c: Claim): number | null {
  if (c.status !== "cancelled" && c.status !== "deposited") return null;
  return (c.closedAt ?? (c.status === "cancelled" ? c.cancelled?.at : null) ?? c.updatedAt).toMillis();
}

/** True once the claim ended more than 180 days ago (same boundary as the list's closedAt >= closedWindowStartMs). */
export function endedTooLongAgo(c: Claim, nowMs = Date.now()): boolean {
  const ended = endedAtMs(c);
  return ended !== null && ended < closedWindowStartMs(nowMs);
}

/** Common checks: link version, round scope (edit/cancel), and the 180-day post-completion rule. */
export function checkClaimLink(c: Claim, p: ClaimTokenPayload, purpose: ClaimLinkPurpose) {
  if (p.v !== c.linkVersion) denied("link_revoked");
  if (endedTooLongAgo(c)) denied("link_expired");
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

/**
 * Tokens for the buttons on the view screen (the view link's holder is the claimant's mailbox).
 * `capExp` (epoch seconds): a list-origin view token's exp; the follow-up token never outlives it (10.3 목록 토큰).
 */
export function mintClaimToken(claimId: string, c: Claim, purpose: ClaimLinkPurpose, capExp?: number): string {
  const normal = expIn(LINK_TTL_DAYS[purpose]);
  const exp = capExp === undefined ? normal : Math.min(normal, capExp);
  const base = { p: purpose, c: claimId, v: c.linkVersion, exp };
  if (purpose === "edit" || purpose === "cancel") return signToken({ ...base, r: c.round });
  if (purpose === "deposit") return signToken({ ...base, pay: c.paymentId ?? "" });
  return signToken(base);
}

/** View token for one row of the my-claims list: current linkVersion, source "list", exp = list expiresAt (seconds). */
export function mintListViewToken(claimId: string, c: Pick<Claim, "linkVersion">, listExpiresAtMs: number): string {
  return signToken({ p: "view", c: claimId, v: c.linkVersion, src: "list", exp: listTokenExp(listExpiresAtMs) });
}

/** Token exp (epoch seconds) for a list expiry in ms; rounded down so the token never outlives the list. */
export const listTokenExp = (listExpiresAtMs: number) => Math.floor(listExpiresAtMs / 1000);

/** The cap (epoch seconds) a view token puts on what it issues: its own exp when list-origin, else none. */
export const followUpCap = (p: ClaimTokenPayload): number | undefined => (p.src === "list" ? p.exp : undefined);
