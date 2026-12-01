// adminUpdateOcrSettings / adminGetOcrSettings (6.9.9) and ocrAvailable in claimant responses (6.9.1 기능 표시).
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/claims/routing", async () => (await import("../claimant/fakes")).routingModule);
vi.mock("../../src/duplicates/reserve", async () => (await import("../claimant/fakes")).reserveModule);
vi.mock("../../src/payments/eligibility", async () => (await import("../claimant/fakes")).eligibilityModule);

import { fakeRequest, seedActiveAccount, staffToken } from "../helpers";
import { db, Timestamp } from "../../src/lib/firebase";
import { expIn, signToken } from "../../src/lib/links";
import { getOcrSettings } from "../../src/ocr/settings";
import { seedOcrSettings } from "../../../scripts/seed-settings.ts";
import { fake } from "../claimant/fakes";
import { H, form, jpeg, latestCode, receipt, req as creq, seedOrg, upload, verifiedDraft } from "../claimant/util";
import { OH, enableOcr, errReason, resetAll } from "./util";

let adminUid: string;
const asAdmin = <T>(data: T, opts: { totp?: boolean; authTimeSec?: number } = {}) =>
  fakeRequest(data, staffToken(adminUid, { totp: opts.totp ?? true, authTimeSec: opts.authTimeSec }));

beforeEach(async () => {
  await resetAll();
  fake.reset();
  adminUid = await seedActiveAccount("admin", "admin", null);
});

describe("adminUpdateOcrSettings", () => {
  it("admin + TOTP + recent sign-in; other accounts refused", async () => {
    expect(await errReason(OH.adminUpdateOcrSettings(asAdmin({ enabled: true }, { totp: false })))).toBe("totp_required");
    expect(await errReason(OH.adminUpdateOcrSettings(asAdmin({ enabled: true }, { authTimeSec: Math.floor(Date.now() / 1000) - 3600 })))).toBe("reauth_required");
    const fin = await seedActiveAccount("finance", "finance", null);
    expect(await errReason(OH.adminUpdateOcrSettings(fakeRequest({ enabled: true }, staffToken(fin))))).toBe("wrong_account_type");
    expect((await db.doc("settings/ocr").get()).exists).toBe(false);
  });

  it("generation: +1 on a real enabled/model/prompt change; same values or limits only keep it; audited", async () => {
    await seedOcrSettings(db);
    expect((await getOcrSettings()).generation).toBe(1);
    expect(await OH.adminUpdateOcrSettings(asAdmin({ enabled: true }))).toMatchObject({ generation: 2, changed: ["enabled"] });
    expect(await OH.adminUpdateOcrSettings(asAdmin({ enabled: true }))).toMatchObject({ generation: 2, changed: [] });
    expect(await OH.adminUpdateOcrSettings(asAdmin({ dailyLimit: 500, monthlyLimit: 5000 }))).toMatchObject({ generation: 2 });
    expect(await OH.adminUpdateOcrSettings(asAdmin({ enabled: false }))).toMatchObject({ generation: 3 });
    expect(await OH.adminUpdateOcrSettings(asAdmin({ enabled: true }))).toMatchObject({ generation: 4 });
    expect(await getOcrSettings()).toMatchObject({ enabled: true, dailyLimit: 500, monthlyLimit: 5000, generation: 4 });
    const audits = await db.collection("auditLogs").where("action", "==", "ocr.settings").get();
    expect(audits.size).toBe(4);
    expect(audits.docs[0].data()).toMatchObject({ target: "settings/ocr", actor: { accountId: "admin", authUid: adminUid } });
    // A reinstall by the seed script never moves the generation.
    expect(await seedOcrSettings(db)).toEqual({ created: false });
    expect((await getOcrSettings()).generation).toBe(4);
  });

  it("limits above the code maximums, unknown models and prompt versions are refused", async () => {
    expect(await errReason(OH.adminUpdateOcrSettings(asAdmin({ dailyLimit: 1001 })))).toBe("ocr_daily_limit_too_high");
    expect(await errReason(OH.adminUpdateOcrSettings(asAdmin({ monthlyLimit: 10001 })))).toBe("ocr_monthly_limit_too_high");
    expect(await errReason(OH.adminUpdateOcrSettings(asAdmin({ model: "gemini-ultra" })))).toBe("ocr_model_not_allowed");
    expect(await errReason(OH.adminUpdateOcrSettings(asAdmin({ promptVersion: "p9" })))).toBe("ocr_prompt_version_unknown");
    expect(await OH.adminUpdateOcrSettings(asAdmin({ dailyLimit: 1000, monthlyLimit: 10000 }))).toMatchObject({ settings: { dailyLimit: 1000, monthlyLimit: 10000 } });
  });

  it("adminGetOcrSettings shows the settings, limits and this Pacific day/month usage", async () => {
    await enableOcr();
    const r = await OH.adminGetOcrSettings(asAdmin({}));
    expect(r).toMatchObject({ settings: { enabled: true }, maxDailyLimit: 1000, maxMonthlyLimit: 10000, usage: { dayCount: 0, monthCount: 0 } });
    await db.doc(`ocrQuota/use_church_${r.usage.month}`).set({ count: 7, expiresAt: Timestamp.now() });
    expect((await OH.adminGetOcrSettings(asAdmin({}))).usage.monthCount).toBe(7);
  });
});

describe("ocrAvailable (6.9.1): same meaning on new, resumed and revision drafts", () => {
  const token = (p: string, c: string, v = 1, r?: number) => signToken({ p, c, v, ...(r ? { r } : {}), exp: expIn(100) });

  it("createDraft (new and resumed) and startClaimRevision / getClaimForEdit", async () => {
    await seedOrg();
    expect((await H.createDraft(creq({}))).ocrAvailable).toBe(false); // settings missing = off
    await enableOcr();
    const a = await H.createDraft(creq({ prepareRequestId: "p_abcdefghij0123" }));
    const b = await H.createDraft(creq({ prepareRequestId: "p_abcdefghij0123" }));
    expect([a.ocrAvailable, b.reused, b.ocrAvailable]).toEqual([true, true, true]);

    const { draftId } = await verifiedDraft("anon-1", "hong@example.com");
    const slot = await upload("anon-1", draftId, await jpeg(3));
    const res: any = await H.submitClaim(creq({ draftId, form: form([receipt("r1", [{ slotId: slot }])]) }));
    await db.doc(`claims/${res.claimId}`).update({
      status: "rejected",
      rejection: { stage: "dept", accountId: "x", authUid: "u", holderRound: 1, holderName: "x", reason: "흐림", at: Timestamp.now() },
    });
    const s = await H.startClaimRevision(creq({ token: token("edit", res.claimId, 1, 1) }));
    expect(s.ocrAvailable).toBe(true);
    await H.sendClaimantEmailCode(creq({ draftId: s.draftId }));
    await H.verifyClaimantEmail(creq({ draftId: s.draftId, code: await latestCode("hong@example.com") }));
    expect((await H.getClaimForEdit(creq({ draftId: s.draftId }))).ocrAvailable).toBe(true);
    await db.doc("settings/ocr").update({ enabled: false });
    expect((await H.getClaimForEdit(creq({ draftId: s.draftId }))).ocrAvailable).toBe(false);
  });
});
