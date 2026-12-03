// Upload slots (design.md 6.5 step 3, 6.6 영수증 처리, 10.3 업로드 칸과 Storage 규칙).
// Budget per draft: 30 files / 60MB, counting open slots plus (revision drafts) the existing files kept.
// Every change bumps draft.version in the same transaction; changes are refused while a submit lock is held.
import { z } from "zod";
import { ALLOWED_UPLOAD_TYPES, LIMITS } from "../shared/constants";
import type { Claim } from "../shared/types";
import { db, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { requireAnonymous } from "../lib/session";
import { invalid, notFound, precondition } from "../lib/errors";
import { randomId, sha256Hex } from "../lib/links";
import { DRAFT_KINDS, draftIdSchema, draftRef, isLocked, loadDraftInTx, slotsCol } from "./drafts";
import type { DraftDoc, SlotDoc } from "./types";

export const uploadPath = (uid: string, draftId: string, slotId: string) => `uploads/${uid}/${draftId}/${slotId}`;
export const slotIdSchema = z.string().regex(/^s_[A-Za-z0-9_-]{8,30}$/);

function budget(d: DraftDoc) {
  const keptBytes = d.keptFiles.reduce((s, f) => s + f.sizeBytes, 0);
  return {
    files: d.slotCount + d.keptFiles.length,
    bytes: d.slotBytes + keptBytes,
  };
}

/** Kind is checked by the caller's positive list (DRAFT_KINDS.uploads = new/revision). */
function assertEditable(d: DraftDoc) {
  if (d.status !== "open") precondition("draft_submitted");
  if (isLocked(d)) precondition("submit_in_progress");
}

export const createUploadSlotDef = defineCallable(
  {
    schema: z.object({
      draftId: draftIdSchema,
      sizeBytes: z.number().int().positive(),
      contentType: z.enum(ALLOWED_UPLOAD_TYPES),
      requestId: z.string().uuid().optional(),
    }),
  },
  async ({ draftId, sizeBytes, contentType, requestId }, req) => {
    const { uid } = requireAnonymous(req);
    if (sizeBytes > LIMITS.bytesPerFile) invalid("file_too_large");
    return db.runTransaction(async (tx) => {
      const d = await loadDraftInTx(tx, uid, draftId, DRAFT_KINDS.uploads);
      const slotId = "s_" + (requestId ? sha256Hex(requestId).slice(0, 24) : randomId(12));
      const ref = slotsCol(draftId).doc(slotId);
      if (requestId) {
        const existing = (await tx.get(ref)).data() as SlotDoc | undefined;
        if (existing) {
          if (existing.maxBytes !== sizeBytes || existing.allowedTypes[0] !== contentType) invalid("upload_request_changed");
          return { slotId, path: existing.path, maxBytes: sizeBytes, expiresAt: existing.expiresAt.toMillis(),
            version: d.version, status: existing.status === "released" ? "released" : existing.expiresAt.toMillis() <= Date.now() ? "expired" : "open" };
        }
      }
      assertEditable(d);
      const b = budget(d);
      if (b.files + 1 > LIMITS.filesPerDraft) precondition("too_many_files");
      if (b.bytes + sizeBytes > LIMITS.bytesPerDraft) precondition("draft_bytes_exceeded");
      const path = uploadPath(uid, draftId, slotId);
      const expiresAt = Timestamp.fromMillis(Date.now() + LIMITS.slotHours * 3600_000);
      const slot: SlotDoc = {
        uid,
        draftId,
        maxBytes: sizeBytes,
        allowedTypes: [contentType],
        expiresAt,
        status: "open",
        path,
        createdAt: Timestamp.now(),
      };
      tx.create(ref, slot);
      tx.update(draftRef(draftId), {
        slotCount: d.slotCount + 1,
        slotBytes: d.slotBytes + sizeBytes,
        version: d.version + 1,
        attachmentVersion: (d.attachmentVersion ?? 0) + 1,
      });
      return { slotId, path, maxBytes: sizeBytes, expiresAt: expiresAt.toMillis(), version: d.version + 1, status: "open" };
    });
  },
);

// releaseUploadSlot: 새 파일을 지우면 그 칸을 반납한다. Each slot is released at most once.
export const releaseUploadSlotDef = defineCallable(
  { schema: z.object({ draftId: draftIdSchema, slotId: slotIdSchema }) },
  async ({ draftId, slotId }, req) => {
    const { uid } = requireAnonymous(req);
    return db.runTransaction(async (tx) => {
      const d = await loadDraftInTx(tx, uid, draftId, DRAFT_KINDS.uploads);
      const ref = slotsCol(draftId).doc(slotId);
      const s = (await tx.get(ref)).data() as SlotDoc | undefined;
      if (!s) notFound("slot_not_found");
      if (s.status === "released") return { released: true, version: d.version };
      assertEditable(d);
      tx.update(ref, { status: "released", releasedAt: Timestamp.now() });
      tx.update(draftRef(draftId), {
        slotCount: Math.max(0, d.slotCount - 1),
        slotBytes: Math.max(0, d.slotBytes - s.maxBytes),
        version: d.version + 1,
        attachmentVersion: (d.attachmentVersion ?? 0) + 1,
      });
      return { released: true, version: d.version + 1 };
    });
  },
);

// updateRevisionFiles: 수정 초안에서 기존 파일을 빼거나 다시 넣는다 (6.6). Files are never deleted; only the budget moves.
export const updateRevisionFilesDef = defineCallable(
  { schema: z.object({ draftId: draftIdSchema, keptFileIds: z.array(z.string().max(60)).max(LIMITS.filesPerDraft) }) },
  async ({ draftId, keptFileIds }, req) => {
    const { uid } = requireAnonymous(req);
    return db.runTransaction(async (tx) => {
      const d = await loadDraftInTx(tx, uid, draftId, ["revision"]);
      assertEditable(d);
      const claim = (await tx.get(db.doc(`claims/${d.claimId}`))).data() as Claim | undefined;
      if (!claim) notFound("claim_not_found");
      const current = new Set(claim.entries.flatMap((e) => e.fileIds));
      const ids = [...new Set(keptFileIds)];
      if (ids.some((id) => !current.has(id))) invalid("file_not_in_claim");
      const snaps = await Promise.all(ids.map((id) => tx.get(db.doc(`claims/${d.claimId}/files/${id}`))));
      const kept = snaps.map((s, i) => ({ fileId: ids[i], sizeBytes: Number(s.data()?.sizeBytes ?? 0) }));
      const next = { ...d, keptFiles: kept };
      const b = budget(next);
      if (b.files > LIMITS.filesPerDraft) precondition("too_many_files");
      if (b.bytes > LIMITS.bytesPerDraft) precondition("draft_bytes_exceeded");
      tx.update(draftRef(draftId), { keptFiles: kept, version: d.version + 1, attachmentVersion: (d.attachmentVersion ?? 0) + 1 });
      return { keptFileIds: ids, remaining: remainingBudget(next), version: d.version + 1 };
    });
  },
);

export const getDraftAttachmentStateDef = defineCallable(
  { schema: z.object({ draftId: draftIdSchema }) },
  async ({ draftId }, req) => {
    const { uid } = requireAnonymous(req);
    return db.runTransaction(async (tx) => {
      const d = await loadDraftInTx(tx, uid, draftId, DRAFT_KINDS.uploads);
      if (d.status !== "open") precondition("draft_submitted");
      const slots = await tx.get(slotsCol(draftId).where("status", "==", "open"));
      return { version: d.version, attachmentVersion: d.attachmentVersion ?? 0,
        openSlotIds: slots.docs.map((slot) => slot.id), keptFileIds: d.keptFiles.map((file) => file.fileId),
        expiredSlotIds: slots.docs.filter((slot) => slot.get("expiresAt").toMillis() <= Date.now()).map((slot) => slot.id) };
    });
  },
);

export function remainingBudget(d: DraftDoc) {
  const b = budget(d);
  return { files: LIMITS.filesPerDraft - b.files, bytes: LIMITS.bytesPerDraft - b.bytes };
}
