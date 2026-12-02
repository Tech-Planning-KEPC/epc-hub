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
import { operatorSetOcrModel } from "../../src/ocr/operator";
import { OCR_ALLOWED_MODELS } from "../../src/ocr/constants";
import { fake } from "../claimant/fakes";
import { H, form, jpeg, latestCode, receipt, req as creq, seedOrg, upload, verifiedDraft } from "../claimant/util";
import { OH, consentOff, consentOn, enableOcr, enableOcrImplicit, errReason, resetAll } from "./util";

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
    // 6.9.9: the model and prompt version are operator-only (settings script); even an allowed value is refused.
    expect(await errReason(OH.adminUpdateOcrSettings(asAdmin({ model: "gemini-ultra" })))).toBe("ocr_model_operator_only");
    expect(await errReason(OH.adminUpdateOcrSettings(asAdmin({ model: "gemini-3.1-flash-lite" })))).toBe("ocr_model_operator_only");
    expect(await errReason(OH.adminUpdateOcrSettings(asAdmin({ promptVersion: "ocr-prompt-v1", enabled: true })))).toBe("ocr_model_operator_only");
    // 1.14: the consent mode is operator-only too.
    expect(await errReason(OH.adminUpdateOcrSettings(asAdmin({ consentMode: "explicit" })))).toBe("ocr_consent_mode_operator_only");
    expect(await errReason(OH.adminUpdateOcrSettings(asAdmin({ consentMode: "implicit", enabled: true })))).toBe("ocr_consent_mode_operator_only");
    expect((await db.doc("settings/ocr").get()).exists).toBe(false);
    expect(await OH.adminUpdateOcrSettings(asAdmin({ dailyLimit: 1000, monthlyLimit: 10000 }))).toMatchObject({ settings: { dailyLimit: 1000, monthlyLimit: 10000 } });
  });

  it("operator model / prompt change (settings script): validated, generation +1 only on a real change, audited", async () => {
    await expect(operatorSetOcrModel({ model: "gemini-3.1-flash-lite", operator: "op@kepc.org" })).rejects.toThrow(/missing/);
    await seedOcrSettings(db);
    await expect(operatorSetOcrModel({ model: "gemini-ultra", operator: "op@kepc.org" })).rejects.toThrow(/not allowed/);
    await expect(operatorSetOcrModel({ promptVersion: "p9", operator: "op@kepc.org" })).rejects.toThrow(/unknown prompt/);
    await expect(operatorSetOcrModel({ operator: "op@kepc.org" })).rejects.toThrow();
    // Same values: nothing written, generation kept.
    expect(await operatorSetOcrModel({ model: "gemini-3.1-flash-lite", promptVersion: "ocr-prompt-v1", operator: "op@kepc.org" })).toMatchObject({ changed: [] });
    expect((await getOcrSettings()).generation).toBe(1);
    // A real change (simulated: the doc holds another value) bumps the generation once and is audited.
    await db.doc("settings/ocr").update({ model: "older-model", generation: 5 });
    const model = Object.keys(OCR_ALLOWED_MODELS)[0];
    expect(await operatorSetOcrModel({ model, operator: "op@kepc.org", dryRun: true })).toMatchObject({ changed: ["model"], after: { generation: 6 } });
    expect((await getOcrSettings()).generation).toBe(5);
    expect(await operatorSetOcrModel({ model, operator: "op@kepc.org" })).toMatchObject({ changed: ["model"], after: { model, generation: 6 } });
    expect(await getOcrSettings()).toMatchObject({ model, generation: 6, enabled: false });
    const audits = await db.collection("auditLogs").where("action", "==", "ocr.settings.operator").get();
    expect(audits.size).toBe(1);
    expect(audits.docs[0].data()).toMatchObject({ actor: "operator", target: "settings/ocr", details: { operator: "op@kepc.org", changed: ["model"] } });
    // The seed rerun never moves it back.
    expect(await seedOcrSettings(db)).toEqual({ created: false });
    expect((await getOcrSettings()).generation).toBe(6);
  });

  it("operator consent mode change (1.14): seed default implicit, validated, +1 only on a real change, audited; admin changes keep it", async () => {
    await seedOcrSettings(db);
    expect((await db.doc("settings/ocr").get()).get("consentMode")).toBe("implicit");
    await expect(operatorSetOcrModel({ consentMode: "maybe", operator: "op@kepc.org" })).rejects.toThrow(/unknown consent mode/);
    expect(await operatorSetOcrModel({ consentMode: "implicit", operator: "op@kepc.org" })).toMatchObject({ changed: [] });
    expect((await getOcrSettings()).generation).toBe(1);
    expect(await operatorSetOcrModel({ consentMode: "explicit", operator: "op@kepc.org", dryRun: true })).toMatchObject({ changed: ["consentMode"], after: { generation: 2 } });
    expect((await getOcrSettings()).consentMode).toBe("implicit");
    expect(await operatorSetOcrModel({ consentMode: "explicit", operator: "op@kepc.org" })).toMatchObject({
      changed: ["consentMode"],
      before: { consentMode: "implicit", generation: 1 },
      after: { consentMode: "explicit", generation: 2 },
    });
    expect(await getOcrSettings()).toMatchObject({ consentMode: "explicit", generation: 2 });
    const audits = await db.collection("auditLogs").where("action", "==", "ocr.settings.operator").get();
    expect(audits.docs.map((d) => d.get("details.changed"))).toEqual([["consentMode"]]);
    // An admin on/off change leaves the consent mode alone.
    await OH.adminUpdateOcrSettings(asAdmin({ enabled: true }));
    expect(await getOcrSettings()).toMatchObject({ enabled: true, consentMode: "explicit", generation: 3 });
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
    // 8.3.0 I4: explicit consent mode = not available to this build's screens (no 1.13 consent screen).
    await enableOcr();
    expect((await H.createDraft(creq({}))).ocrAvailable).toBe(false);
    await resetAll();
    await seedOrg();
    await enableOcrImplicit();
    const a = await H.createDraft(creq({ prepareRequestId: "p_abcdefghij0123" }));
    const b = await H.createDraft(creq({ prepareRequestId: "p_abcdefghij0123" }));
    expect([a.ocrAvailable, b.reused, b.ocrAvailable]).toEqual([true, true, true]);
    // ocrConsentGen (6.9.1): 0 for a fresh draft; a reused draft answers the server's current gen so the screen's
    // first [켜기] is not refused as gen_mismatch.
    expect([a.ocrConsentGen, b.ocrConsentGen]).toEqual([0, 0]);
    await consentOn("anon-1", a.draftId);
    await consentOff("anon-1", a.draftId);
    const c = await H.createDraft(creq({ prepareRequestId: "p_abcdefghij0123" }));
    expect([c.reused, c.draftId, c.ocrConsentGen]).toEqual([true, a.draftId, 2]);
    expect(await consentOn("anon-1", a.draftId)).toBe(3);

    const { draftId } = await verifiedDraft("anon-1", "hong@example.com");
    const slot = await upload("anon-1", draftId, await jpeg(3));
    const res: any = await H.submitClaim(creq({ draftId, form: form([receipt("r1", [{ slotId: slot }])]) }));
    await db.doc(`claims/${res.claimId}`).update({
      status: "rejected",
      rejection: { stage: "dept", accountId: "x", authUid: "u", holderRound: 1, holderName: "x", reason: "흐림", at: Timestamp.now() },
    });
    const s = await H.startClaimRevision(creq({ token: token("edit", res.claimId, 1, 1) }));
    expect([s.ocrAvailable, s.ocrConsentGen]).toEqual([true, 0]);
    await H.sendClaimantEmailCode(creq({ draftId: s.draftId }));
    await H.verifyClaimantEmail(creq({ draftId: s.draftId, code: await latestCode("hong@example.com") }));
    expect(await H.getClaimForEdit(creq({ draftId: s.draftId }))).toMatchObject({ ocrAvailable: true, ocrConsentGen: 0 });
    await consentOn("anon-1", s.draftId);
    expect((await H.getClaimForEdit(creq({ draftId: s.draftId }))).ocrConsentGen).toBe(1);
    await db.doc("settings/ocr").update({ consentMode: "explicit" });
    expect((await H.getClaimForEdit(creq({ draftId: s.draftId }))).ocrAvailable).toBe(false);
    await db.doc("settings/ocr").update({ consentMode: "implicit", enabled: false });
    expect((await H.getClaimForEdit(creq({ draftId: s.draftId }))).ocrAvailable).toBe(false);
  });
});
