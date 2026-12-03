import { describe, expect, it } from "vitest";
import { emptyForm, type UiFile } from "./formModel";
import { rebindReview, reviewAttachmentsMatch, reviewSnapshot } from "./reviewSnapshot";

const uploaded: UiFile = {
  key: "new", kind: "new", slotId: "slot-1", generation: "1", sha256: "a".repeat(64), contentType: "image/jpeg", sizeBytes: 123, status: "done",
};
const kept: UiFile = {
  key: "existing", kind: "existing", fileId: "file-1", contentType: "application/pdf", sizeBytes: 321, status: "done",
};

describe("claim review snapshot", () => {
  it("keeps the displayed receipt, duplicate result and submitted data stable after editing changes", () => {
    const form = emptyForm();
    const card = form.receipts[0];
    card.receiptDate = "2026-11-20";
    card.receiptAmount = "10.00";
    card.merchant = "Test shop";
    card.files = [{ ...uploaded }];
    const own = { [card.receiptId]: { cardId: card.receiptId, status: "unchecked" as const, matches: [], more: null, partial: true } };
    const frozen = reviewSnapshot(form, own, { version: 12, attachmentVersion: 6 });
    card.merchant = "New shop";
    card.files[0].slotId = "different-slot";
    own[card.receiptId].partial = false;
    expect(frozen.form.receipts[0].merchant).toBe("Test shop");
    expect(frozen.form.receipts[0].files[0].slotId).toBe("slot-1");
    expect(frozen.ownDup[card.receiptId]?.partial).toBe(true);
    expect(frozen.payload).toEqual(reviewSnapshot(frozen.form, frozen.ownDup, { version: 15, attachmentVersion: 6 }).payload);
    expect(frozen.version).toBe(12);
  });

  it("rebinds only authentication changes and keeps the same submitted data", () => {
    const form = emptyForm();
    form.receipts[0].files = [{ ...uploaded }];
    const snapshot = reviewSnapshot(form, {}, { version: 12, attachmentVersion: 6 });
    const state = { version: 13, attachmentVersion: 6, openSlotIds: ["slot-1"], keptFileIds: [] };
    const rebound = rebindReview(snapshot, state);
    expect(rebound?.payload).toBe(snapshot.payload);
    expect(rebound?.version).toBe(13);
    expect(rebindReview(snapshot, { ...state, version: 15, attachmentVersion: 14 })).toBeNull();
    expect(rebindReview(snapshot, { ...state, openSlotIds: ["another-slot"] })).toBeNull();
  });

  it("blocks review when an attachment or its uploaded metadata is unresolved", () => {
    const form = emptyForm();
    form.receipts[0].files = [{ ...uploaded }, { ...kept }];
    const state = { version: 12, attachmentVersion: 6, openSlotIds: ["slot-1"], keptFileIds: ["file-1"] };
    expect(reviewAttachmentsMatch(form, state)).toBe(true);
    expect(reviewAttachmentsMatch(form, { ...state, openSlotIds: ["slot-1", "uncertain"] })).toBe(false);
    expect(reviewAttachmentsMatch(form, { ...state, keptFileIds: [] })).toBe(false);
    expect(reviewAttachmentsMatch(form, { ...state, expiredSlotIds: ["slot-1"] })).toBe(false);
    form.receipts[0].files[0].generation = undefined;
    expect(reviewAttachmentsMatch(form, state)).toBe(false);
  });
});
