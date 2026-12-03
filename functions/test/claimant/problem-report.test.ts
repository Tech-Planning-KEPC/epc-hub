import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { checkOwnDuplicatesDef } from "../../src/duplicates/ownCheck";
import { sha256Hex } from "../../src/lib/links";
import { pacificDate } from "../../src/shared/time";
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

  it("counts a replay once and alerts only once when the project reaches 50 reports", async () => {
    const day = pacificDate(new Date());
    const daily = db.doc(`counters/problem-report-${day}`);
    await daily.set({ count: 49 });
    const draftId = await reportDraft();
    await verifyReport(draftId);
    const submit = (id: string) => H.submitProblemReport(req({ draftId: id, text: "Synthetic report example" }));
    expect(await submit(draftId)).toEqual(await submit(draftId));
    const second = await reportDraft();
    await H.sendClaimantEmailCode(req({ draftId: second, email: "other@example.test", requestId: firstRequest }));
    await H.verifyClaimantEmail(req({ draftId: second, code: await latestCode("other@example.test") }));
    expect(await errReason(submit(second))).toBe("problem_report_rate_limited");
    expect(await errReason(submit(second))).toBe("problem_report_rate_limited");
    expect((await daily.get()).data()).toMatchObject({ count: 50, limitAlerted: true });
    expect((await db.collection("problemReports").get()).size).toBe(1);
    expect((await db.collection("mailEvents").where("type", "==", "job_failed").get()).size).toBe(1);
  });

  it("stops issuing report codes at the independent daily ceiling", async () => {
    const day = pacificDate(new Date());
    const limit = sha256Hex(`reportCode:all:${day}`).slice(0, 40);
    await db.doc(`rateLimits/${limit}`).set({ count: 100, windowStart: 0 });
    const draftId = await reportDraft();
    const input = { draftId, email: testEmail, requestId: firstRequest };
    expect(await errReason(H.sendClaimantEmailCode(req(input)))).toBe("email_code_rate_limited");
    expect((await db.collection("mailEvents").where("type", "==", "claimant_email_code").get()).empty).toBe(true);
  });
});
