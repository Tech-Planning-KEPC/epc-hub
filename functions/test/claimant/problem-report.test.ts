import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { checkOwnDuplicatesDef } from "../../src/duplicates/ownCheck";
import { resetEmulators } from "../helpers";
import { errReason, H, latestCode, req } from "./util";

beforeEach(resetEmulators);

const testEmail = "reporter@example.com";
const firstRequest = "report-request-0001";

async function reportDraft() {
  return (await H.createDraft(req({ kind: "report" }))).draftId;
}

async function verifyReport(draftId: string) {
  await H.sendClaimantEmailCode(req({ draftId, email: testEmail, requestId: firstRequest }));
  return H.verifyClaimantEmail(req({ draftId, code: await latestCode(testEmail) }));
}

describe("Q68 problem report", () => {
  it("accepts a verified draft once, retains only allowed diagnostics, and stores no report text in the mail event", async () => {
    const draftId = await reportDraft();
    expect((await verifyReport(draftId)).deviceSecret).toBeNull();
    const send = () => H.submitProblemReport(req({ draftId, text: "  Synthetic\u202E report body  ", device: { screen: "home", browser: "bad", href: "/claim/view#token" } }));
    const [first, second] = await Promise.all([send(), send()]);
    expect(first).toEqual(second);
    expect(first.reportNumber).toMatch(/^R-\d{8}-0001$/);
    const stored = (await db.doc("problemReports/" + draftId).get()).data();
    expect(stored).toMatchObject({ text: "Synthetic report body", email: testEmail, device: { screen: "home" } });
    expect(stored?.device).toEqual({ screen: "home" });
    const jobs = await db.collection("mailEvents").where("type", "==", "problem_report").get();
    expect(jobs.size).toBe(1);
    expect(jobs.docs[0].get("data")).toMatchObject({ reportId: draftId });
    expect(jobs.docs[0].get("data.text")).toBeUndefined();
    expect(jobs.docs[0].get("data.email")).toBeUndefined();
  });

  it("does not send the same code twice, and limits distinct resend requests", async () => {
    const draftId = await reportDraft();
    const request = { draftId, email: testEmail, requestId: firstRequest };
    expect(await H.sendClaimantEmailCode(req(request))).toEqual(await H.sendClaimantEmailCode(req(request)));
    expect(await errReason(H.sendClaimantEmailCode(req({ ...request, requestId: "report-request-0002" })))).toBe("email_code_rate_limited");
    expect((await db.collection("mailEvents").where("type", "==", "claimant_email_code").get()).size).toBe(1);
  });

  it("rejects unverified, expired, foreign and cross-purpose drafts", async () => {
    const draftId = await reportDraft();
    const input = { draftId, text: "Synthetic report example" };
    expect(await errReason(H.submitProblemReport(req(input)))).toBe("email_not_verified");
    await verifyReport(draftId);
    expect(await errReason(H.submitProblemReport(req(input, "anon-other")))).toBe("draft_not_owned");
    expect(await errReason(H.createUploadSlot(req({ draftId, sizeBytes: 1024, contentType: "image/jpeg" })))).toBe("draft_wrong_kind");
    const cards = [{ cardId: "receipt", receiptDate: "2026-12-02", receiptAmount: "10.00" }];
    expect(await errReason(checkOwnDuplicatesDef.handler(req({ draftId, cards })))).toBe("draft_wrong_kind");
    await db.doc("drafts/" + draftId).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) });
    expect(await errReason(H.submitProblemReport(req(input)))).toBe("draft_expired");
  });

  it("revokes the verified address when the claimant changes it", async () => {
    const draftId = await reportDraft();
    await verifyReport(draftId);
    const reset = () => H.resetProblemReportEmail(req({ draftId }));
    await expect(reset()).resolves.toEqual({ reset: true });
    await expect(reset()).resolves.toEqual({ reset: true });
    expect(await errReason(H.submitProblemReport(req({ draftId, text: "Synthetic report example" })))).toBe("draft_replaced");
    expect((await db.doc("drafts/" + draftId).get()).get("email")).toBeNull();
  });
});
