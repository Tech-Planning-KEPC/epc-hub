// getMyClaim / getMyReceiptUrl (design.md 8.1 개인 조회 화면, 10.2 청구자 열).
// Opening the view link changes nothing; actions happen only from explicit button presses (POST callables).
import { z } from "zod";
import { LIMITS } from "../shared/constants";
import type { Claim, ClaimContact, ClaimEvent, ClaimFile, Payment } from "../shared/types";
import { claimantActions } from "../shared/claimRules";
import { bucket, db } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { denied, invalid, notFound, precondition } from "../lib/errors";
import { requireAnonymous } from "../lib/session";
import { followUpCap, loadClaimByToken, mintClaimToken } from "./tokens";
import { draftIdSchema, loadDraft, requireVerified } from "./drafts";
import { signedReadUrl } from "../claims/read";
import { assertRevisionCurrent } from "./revisionState";

const tokenSchema = z.string().min(10).max(4096);

async function filesOf(claimId: string, c: Claim) {
  const ids = [...new Set(c.entries.flatMap((e) => e.fileIds))];
  if (!ids.length) return new Map<string, ClaimFile>();
  const snaps = await db.getAll(...ids.map((id) => db.doc(`claims/${claimId}/files/${id}`)));
  return new Map(snaps.filter((s) => s.exists).map((s) => [s.id, s.data() as ClaimFile]));
}

export function publicEntries(c: Claim, files: Map<string, ClaimFile>) {
  return c.entries.map((e) => ({
    receiptId: e.receiptId,
    receiptDate: e.receiptDate,
    merchant: e.merchant,
    noMerchant: !!e.noMerchant,
    receiptAmountCents: e.receiptAmountCents,
    claimedCents: e.claimedCents,
    partialReason: e.partialReason,
    duplicateException: e.duplicateException,
    allocations: e.allocations,
    files: e.fileIds.map((id) => {
      const f = files.get(id);
      return { fileId: id, contentType: f?.contentType ?? null, pages: f?.pages ?? null, sizeBytes: f?.sizeBytes ?? null };
    }),
  }));
}

function actorName(a: ClaimEvent["actor"]) {
  return typeof a === "object" && a ? a.holderName ?? null : null;
}

export const getMyClaimDef = defineCallable({ schema: z.object({ token: tokenSchema }) }, async ({ token }) => {
  const { claimId, claim: c, payload } = await loadClaimByToken(token, "view");
  // List-origin token (1.16): follow-up tokens never outlive it; mail-link tokens keep their own lifetimes.
  const cap = followUpCap(payload);
  const [files, contactSnap, eventsSnap, paySnap] = await Promise.all([
    filesOf(claimId, c),
    db.doc(`claims/${claimId}/private/contact`).get(),
    db.collection(`claims/${claimId}/events`).orderBy("at", "asc").limit(200).get(),
    c.paymentId ? db.doc(`payments/${c.paymentId}`).get() : Promise.resolve(null),
  ]);
  const contact = contactSnap.data() as ClaimContact | undefined;
  const pay = paySnap?.data() as Payment | undefined;
  const { canEdit, canCancel, lastChance } = claimantActions(c);
  return {
    claimId,
    claimNo: c.claimNo,
    status: c.status,
    round: c.round,
    committeeName: c.committeeName,
    departmentName: c.departmentName,
    totalCents: c.totalCents,
    entries: publicEntries(c, files),
    claimant: c.claimant,
    payee: c.payee,
    effectivePayee: c.effectivePayee,
    effectiveAddress: contact?.effectiveAddress ?? null,
    restored: c.restoreInfo && c.restoreInfo.fromStatus !== "rejected" ? { reason: c.restoreInfo.reason } : null,
    rejection: c.rejection ? { stage: c.rejection.stage, reason: c.rejection.reason, at: c.rejection.at.toMillis() } : null,
    cancelled: c.cancelled
      ? { byClaimant: c.cancelled.by === "claimant", reason: c.cancelled.reason ?? null, at: c.cancelled.at?.toMillis() ?? null }
      : null,
    timeline: eventsSnap.docs.map((s) => {
      const e = s.data() as ClaimEvent;
      return {
        type: e.type,
        round: e.round,
        stage: e.stage ?? null,
        at: e.at?.toMillis() ?? null,
        name: actorName(e.actor),
        reason: e.type === "rejected" || e.type === "cancelled" || e.type === "payment_void" ? e.reason ?? null : null,
      };
    }),
    payment: pay
      ? { checkNumber: pay.checkNumber, issuedDate: pay.issuedDate, status: pay.status, delivery: pay.payee?.delivery ?? null }
      : null,
    submittedAt: c.submittedAt.toMillis(),
    /** Set only when opened from the my-claims list: when the list (and everything it opened) expires (ms). */
    listExpiresAt: cap !== undefined ? cap * 1000 : null,
    actions: {
      // One rule for screens, mail, link reissue, and revision start (6.6 회차 한도 안내).
      canRevise: canEdit,
      lastChance,
      roundsLeft: Math.max(0, LIMITS.maxRounds - c.round),
      editToken: canEdit ? mintClaimToken(claimId, c, "edit", cap) : null,
      cancelToken: canCancel ? mintClaimToken(claimId, c, "cancel", cap) : null,
      depositToken: c.status === "check_sent" && c.paymentId && pay?.status === "sent" ? mintClaimToken(claimId, c, "deposit", cap) : null,
    },
  };
});

/**
 * Short-lived URL for one of the claimant's own current-round receipts. Authorised by the view token, or by a
 * verified revision draft of the same claim (edit screen).
 */
export const getMyReceiptUrlDef = defineCallable(
  { schema: z.object({ token: tokenSchema.optional(), draftId: draftIdSchema.optional(), fileId: z.string().max(60) }) },
  async ({ token, draftId, fileId }, req) => {
    let claimId: string;
    let claim: Claim;
    let seconds: number = LIMITS.receiptUrlSeconds;
    if (token) {
      let payload;
      ({ claimId, claim, payload } = await loadClaimByToken(token, "view"));
      // List-origin token: the URL lives min(5 minutes, what is left of the list).
      const cap = followUpCap(payload);
      if (cap !== undefined) seconds = Math.min(seconds, cap - Math.floor(Date.now() / 1000));
      if (seconds <= 0) denied("link_invalid");
    } else if (draftId) {
      requireAnonymous(req);
      const { draft } = await loadDraft(req, draftId, ["revision"]);
      requireVerified(draft);
      if (draft.status !== "open") precondition("draft_submitted");
      claimId = draft.claimId;
      const current = (await db.doc(`claims/${claimId}`).get()).data() as Claim | undefined;
      assertRevisionCurrent(current, draft, draftId);
      claim = current;
    } else {
      return invalid("token_required");
    }
    if (!claim.entries.some((e) => e.fileIds.includes(fileId))) notFound("file_not_found");
    const f = (await db.doc(`claims/${claimId}/files/${fileId}`).get()).data() as ClaimFile | undefined;
    if (!f) notFound("file_not_found");
    // The Storage emulator cannot sign URLs (no credentials): use the workflow module's emulator URL there.
    if (process.env.FIREBASE_STORAGE_EMULATOR_HOST || process.env.STORAGE_EMULATOR_HOST) {
      return { url: await signedReadUrl(f.path, seconds), contentType: f.contentType, expiresInSeconds: seconds };
    }
    // Stored objects keep Content-Disposition: attachment (10.3); <img> rendering still works with it.
    const file = bucket().file(f.path, { generation: f.generation as any });
    const sign = file.getSignedUrl({
      version: "v4",
      action: "read",
      expires: Date.now() + seconds * 1000,
    });
    const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error("sign timeout")), 10_000));
    try {
      const [url] = await Promise.race([sign, timeout]);
      return { url, contentType: f.contentType, expiresInSeconds: seconds };
    } catch {
      return precondition("receipt_url_unavailable");
    }
  },
);
