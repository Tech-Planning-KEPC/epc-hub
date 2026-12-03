import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../src/lib/firebase";
import { resetEmulators } from "../helpers";
import { errReason, form, H, receipt, req, verifiedDraft } from "./util";

beforeEach(resetEmulators);
afterEach(() => vi.unstubAllEnvs());

describe("Q69 upload slots", () => {
  it("allocates once per request, returns the same version and does not reopen a released slot", async () => {
    const { draftId } = await H.createDraft(req({}));
    expect((await H.getDraftAttachmentState(req({ draftId }))).attachmentVersion).toBe(0);
    const input = { draftId, sizeBytes: 1024, contentType: "image/jpeg", requestId: "0cc2cbbd-f629-4f67-b804-7dfe5539582a" };
    const [first, second] = await Promise.all([H.createUploadSlot(req(input)), H.createUploadSlot(req(input))]);
    expect(first).toMatchObject({ slotId: second.slotId, version: second.version });
    expect((await db.doc("drafts/" + draftId).get()).get("slotCount")).toBe(1);
    expect(await errReason(H.createUploadSlot(req({ ...input, sizeBytes: 2048 })))).toBe("upload_request_changed");
    const released = await H.releaseUploadSlot(req({ draftId, slotId: first.slotId }));
    expect(await H.createUploadSlot(req(input))).toMatchObject({ slotId: first.slotId, status: "released", version: released.version });
    expect(await H.getDraftAttachmentState(req({ draftId }))).toMatchObject({ version: released.version, attachmentVersion: 2, openSlotIds: [] });
  });

  it("rejects an older review version before taking a submit lock", async () => {
    const { draftId } = await verifiedDraft("anon-1", "claimant@example.test");
    const initial = await H.getDraftAttachmentState(req({ draftId }));
    const slot = await H.createUploadSlot(req({ draftId, sizeBytes: 1024, contentType: "image/jpeg" }));
    const reviewed = form([receipt("r1", [{ slotId: slot.slotId }])]);
    const result = H.submitClaim(req({ draftId, form: reviewed, expectedDraftVersion: initial.version }));
    expect(await errReason(result)).toBe("draft_changed");
    expect((await db.doc("drafts/" + draftId).get()).get("lock")).toBeNull();
    expect((await db.collection("claims").get()).empty).toBe(true);
  });
});

describe("Q69 submission warm-up", () => {
  it("limits the same draft and writes only dedicated counters", async () => {
    const { draftId } = await verifiedDraft("anon-1", "claimant@example.test");
    const draft = db.doc("drafts/" + draftId);
    const initial = await draft.get();
    const requestsBefore = await db.collection("rateLimits").get();
    const call = (uid = "anon-1", id = draftId) => H.submitClaim(req({ draftId: id, mode: "warm" }, uid));
    vi.stubEnv("SUBMIT_WARM_ENABLED", "false");
    await expect(call()).resolves.toEqual({ warm: false });
    vi.stubEnv("SUBMIT_WARM_ENABLED", "true");
    await expect(call("foreign")).resolves.toEqual({ warm: false });
    const report = await H.createDraft(req({ kind: "report" }));
    await expect(call("anon-1", report.draftId)).resolves.toEqual({ warm: false });
    await expect(call()).resolves.toEqual({ warm: true });
    await expect(call()).resolves.toEqual({ warm: false });
    expect((await draft.get()).updateTime?.isEqual(initial.updateTime!)).toBe(true);
    expect((await db.collection("rateLimits").get()).size).toBe(requestsBefore.size + 3);
    for (const collection of ["claims", "claimantLimits", "submitDecisions", "ocrQuota"]) {
      expect((await db.collection(collection).get()).empty).toBe(true);
    }
    expect((await db.collection("mailEvents").get()).size).toBe(1);
  });
});
