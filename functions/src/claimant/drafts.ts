// Drafts (design.md 6.5 step 1, 6.6 수정 초안). Every claimant call is tied to an anonymous session and a draft.
import type { CallableRequest } from "firebase-functions/v2/https";
import type { DocumentReference, DocumentSnapshot, Transaction } from "firebase-admin/firestore";
import { z } from "zod";
import { LIMITS } from "../shared/constants";
import { db, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { clientIp, requireAnonymous } from "../lib/session";
import { denied, notFound, precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { randomId } from "../lib/links";
import type { DraftDoc, DraftKind } from "./types";

export const draftRef = (draftId: string) => db.doc(`drafts/${draftId}`) as DocumentReference<DraftDoc>;
export const slotsCol = (draftId: string) => db.collection(`drafts/${draftId}/slots`);
export const emailKeyOf = (email: string) => email.trim().toLowerCase();

export const draftIdSchema = z.string().regex(/^d_[A-Za-z0-9_-]{10,40}$/);

export function newDraftDoc(kind: DraftKind, uid: string, claimId: string, extra: Partial<DraftDoc> = {}): DraftDoc {
  const now = Timestamp.now();
  return {
    kind,
    uid,
    claimId,
    baseRound: null,
    status: "open",
    version: 1,
    fixedEmail: null,
    email: null,
    emailKey: null,
    emailVerifiedAt: null,
    emailVerifiedBy: null,
    deviceVerifiedAt: null,
    emailCode: null,
    slotCount: 0,
    slotBytes: 0,
    keptFiles: [],
    lock: null,
    rejectCount: 0,
    lastDecision: null,
    submittedAt: null,
    resultRound: null,
    createdAt: now,
    expiresAt: Timestamp.fromMillis(now.toMillis() + LIMITS.draftHours * 3600_000),
    ...extra,
  };
}

/** Validate ownership and expiry of a draft snapshot. Submitted drafts pass (callers decide). */
export function checkDraft(snap: DocumentSnapshot<DraftDoc>, uid: string, kinds?: DraftKind[]): DraftDoc {
  const d = snap.data();
  if (!d) notFound("draft_not_found");
  if (d.uid !== uid) denied("draft_not_owned");
  if (d.status === "void") precondition("draft_replaced");
  if (d.status === "open" && d.expiresAt.toMillis() <= Date.now()) precondition("draft_expired");
  if (kinds && !kinds.includes(d.kind)) precondition("draft_wrong_kind");
  return d;
}

export async function loadDraft(req: CallableRequest, draftId: string, kinds?: DraftKind[]) {
  const { uid } = requireAnonymous(req);
  const snap = await draftRef(draftId).get();
  return { uid, draft: checkDraft(snap, uid, kinds) };
}

export async function loadDraftInTx(tx: Transaction, uid: string, draftId: string, kinds?: DraftKind[]) {
  const snap = await tx.get(draftRef(draftId));
  return checkDraft(snap, uid, kinds);
}

export const isLocked = (d: DraftDoc) => !!d.lock && d.lock.expiresAt.toMillis() > Date.now();

export function requireVerified(d: DraftDoc): { email: string; emailKey: string } {
  if (!d.email || !d.emailKey || !d.emailVerifiedAt) precondition("email_not_verified");
  return { email: d.email, emailKey: d.emailKey };
}

// createDraft: 작성 화면을 열면 서버가 초안을 만든다 (48시간). The claim id is allocated now so storage paths are stable.
export const createDraftDef = defineCallable({ schema: z.object({}).passthrough() }, async (_data, req) => {
  const { uid } = requireAnonymous(req);
  await hitLimits([
    { key: `createDraft:uid:${uid}`, max: 30, windowSeconds: 3600 },
    { key: `createDraft:ip:${clientIp(req)}`, max: 200, windowSeconds: 3600 },
  ]);
  const draftId = `d_${randomId(16)}`;
  const doc = newDraftDoc("new", uid, `c_${randomId(15)}`);
  await draftRef(draftId).create(doc);
  return { draftId, expiresAt: doc.expiresAt.toMillis() };
});
