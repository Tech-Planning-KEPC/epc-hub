// 1.16: lookup drafts and positive kind lists, remembered devices (Q53), code-only revision/cancel, getClaimantPrefill (Q52).
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/claims/routing", async () => (await import("./fakes")).routingModule);
vi.mock("../../src/duplicates/reserve", async () => (await import("./fakes")).reserveModule);
vi.mock("../../src/payments/eligibility", async () => (await import("./fakes")).eligibilityModule);

import { resetEmulators } from "../helpers";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { expIn, signToken } from "../../src/lib/links";
import { draftRef, newDraftDoc } from "../../src/claimant/drafts";
import { cleanupExpiredDrafts } from "../../src/jobs/cleanup";
import { fake } from "./fakes";
import { H, errReason, form, jpeg, latestCode, receipt, req, seedOrg, upload, verifiedDraft } from "./util";

beforeEach(async () => {
  await resetEmulators();
  fake.reset();
  await bucket().deleteFiles({ force: true }).catch(() => undefined);
  await seedOrg();
});

const draft = async (id: string) => (await db.doc(`drafts/${id}`).get()).data()!;

async function lookupVerified(uid: string, email: string) {
  const { draftId } = await H.createDraft(req({ kind: "lookup" }, uid));
  await H.sendClaimantEmailCode(req({ draftId, email }, uid));
  const v = await H.verifyClaimantEmail(req({ draftId, code: await latestCode(email) }, uid));
  return { draftId, v };
}

/** Device-verify a fresh new draft with a remembered secret. */
async function deviceDraft(uid: string, email: string, secret: string) {
  const { draftId } = await H.createDraft(req({}, uid));
  await H.verifyClaimantEmail(req({ draftId, deviceSecret: secret, email }, uid));
  return draftId;
}

describe("lookup drafts (10.3 조회용 초안)", () => {
  it("validates the kind, keeps lookup and new apart, and keeps one open lookup per session", async () => {
    expect(await errReason(H.createDraft(req({ kind: "cancel" }, "anon-1")))).toBe("invalid_input");
    expect(await errReason(H.createDraft(req({ kind: "bogus" }, "anon-1")))).toBe("invalid_input");
    const PRID = "p_shared0123456";
    const n = await H.createDraft(req({ prepareRequestId: PRID }, "anon-1"));
    const l1 = await H.createDraft(req({ prepareRequestId: PRID, kind: "lookup" }, "anon-1"));
    expect(l1.draftId).not.toBe(n.draftId);
    expect(l1).toMatchObject({ kind: "lookup", reused: false, ocrAvailable: false });
    expect((await draft(n.draftId)).status).toBe("open"); // the new draft is untouched
    const again = await H.createDraft(req({ prepareRequestId: PRID, kind: "lookup" }, "anon-1"));
    expect(again).toMatchObject({ draftId: l1.draftId, reused: true });
    const n2 = await H.createDraft(req({ prepareRequestId: PRID }, "anon-1"));
    expect(n2).toMatchObject({ draftId: n.draftId, reused: true });

    const d1 = await draft(l1.draftId);
    expect(d1.kind).toBe("lookup");
    expect(d1.expiresAt.toMillis() - d1.createdAt.toMillis()).toBe(45 * 60_000);
    // A second lookup closes the first one; the new draft stays open.
    const l2 = await H.createDraft(req({ kind: "lookup" }, "anon-1"));
    expect((await draft(l1.draftId)).status).toBe("void");
    expect((await draft(l2.draftId)).status).toBe("open");
    expect((await draft(n.draftId)).status).toBe("open");
    expect(await errReason(H.sendClaimantEmailCode(req({ draftId: l1.draftId, email: "a@example.com" }, "anon-1")))).toBe("draft_replaced");
  });

  it("is refused by uploads, duplicates, prefill, submit, eligibility, public-device switch; never uses or issues a device", async () => {
    const { deviceSecret } = await verifiedDraft("anon-1", "a@example.com");
    expect(deviceSecret).toBeTruthy();
    const devices = (await db.collection("verifiedDevices").get()).size;
    const { draftId: lk } = await H.createDraft(req({ kind: "lookup" }, "anon-1"));
    expect(await errReason(H.verifyClaimantEmail(req({ draftId: lk, deviceSecret, email: "a@example.com" }, "anon-1")))).toBe("device_not_allowed");
    await H.sendClaimantEmailCode(req({ draftId: lk, email: "a@example.com" }, "anon-1"));
    const v = await H.verifyClaimantEmail(req({ draftId: lk, code: await latestCode("a@example.com") }, "anon-1"));
    expect(v.deviceSecret).toBeNull();
    expect((await db.collection("verifiedDevices").get()).size).toBe(devices);

    expect(await errReason(H.createUploadSlot(req({ draftId: lk, sizeBytes: 10, contentType: "image/jpeg" }, "anon-1")))).toBe("draft_wrong_kind");
    expect(await errReason(H.releaseUploadSlot(req({ draftId: lk, slotId: "s_abcdefghij" }, "anon-1")))).toBe("draft_wrong_kind");
    expect(await errReason(H.checkDraftDuplicates(req({ draftId: lk, receipts: [] }, "anon-1")))).toBe("draft_wrong_kind");
    expect(await errReason(H.getClaimantPrefill(req({ draftId: lk }, "anon-1")))).toBe("draft_wrong_kind");
    expect(await errReason(H.checkClaimantEligibility(req({ draftId: lk }, "anon-1")))).toBe("draft_wrong_kind");
    expect(await errReason(H.setDraftPublicDevice(req({ draftId: lk }, "anon-1")))).toBe("draft_wrong_kind");
    const f = form([receipt("r1", [{ slotId: "s_abcdefghij" }])]);
    expect(await errReason(H.submitClaim(req({ draftId: lk, form: f }, "anon-1")))).toBe("draft_wrong_kind");
  });

  it("splits the deadline: 45-minute preparation, then verification + 30 minutes once, never extended", async () => {
    const { draftId, v } = await lookupVerified("anon-1", "a@example.com");
    const d = await draft(draftId);
    expect(d.emailVerifiedBy).toBe("code");
    expect(d.expiresAt.toMillis() - d.emailVerifiedAt.toMillis()).toBe(30 * 60_000);
    expect(v.expiresAt).toBe(d.expiresAt.toMillis());
    // No second code on a verified lookup (would renew the window).
    expect(await errReason(H.sendClaimantEmailCode(req({ draftId, email: "a@example.com" }, "anon-1")))).toBe("lookup_already_verified");

    // Preparation deadline: past it no code is issued; a code never outlives it.
    const { draftId: p } = await H.createDraft(req({ kind: "lookup" }, "anon-2"));
    await db.doc(`drafts/${p}`).update({ expiresAt: Timestamp.fromMillis(Date.now() + 5 * 60_000) });
    const sent = await H.sendClaimantEmailCode(req({ draftId: p, email: "b@example.com" }, "anon-2"));
    expect(sent.minutes).toBeLessThanOrEqual(5);
    const pd = await draft(p);
    expect(pd.emailCode.expiresAt.toMillis()).toBeLessThanOrEqual(pd.expiresAt.toMillis());
    await db.doc(`drafts/${p}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    expect(await errReason(H.sendClaimantEmailCode(req({ draftId: p, email: "b@example.com" }, "anon-2")))).toBe("draft_expired");
    expect(await errReason(H.verifyClaimantEmail(req({ draftId: p, code: await latestCode("b@example.com") }, "anon-2")))).toBe("draft_expired");
  });

  it("expired lookup drafts (no slots) are deleted by the cleanup job", async () => {
    const { draftId } = await lookupVerified("anon-1", "a@example.com");
    await db.doc(`drafts/${draftId}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    const r = await cleanupExpiredDrafts({ nowMs: Date.now() } as any);
    expect(r.deleted).toBe(1);
    expect((await db.doc(`drafts/${draftId}`).get()).exists).toBe(false);
  });
});

describe("remembered devices (10.3 기기 기억, Q53)", () => {
  it("issues a 90-day record automatically on a new-draft code verification, storing only a hash", async () => {
    const { draftId, deviceSecret } = await verifiedDraft("anon-1", "Hong@Example.com");
    expect(deviceSecret).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    const devs = await db.collection("verifiedDevices").get();
    expect(devs.size).toBe(1);
    const dev = devs.docs[0].data();
    expect(dev).toMatchObject({ emailKey: "hong@example.com", status: "active" });
    expect(dev.expiresAt.toMillis() - dev.issuedAt.toMillis()).toBe(90 * 86400_000);
    expect(JSON.stringify(dev)).not.toContain(deviceSecret!);
    expect((await draft(draftId)).verifiedDeviceId).toBeNull();
  });

  it("issues nothing from revision or cancel drafts", async () => {
    const claimId = "c_abcdefghijklmno";
    for (const kind of ["revision", "cancel"] as const) {
      const id = `d_${kind}0123456789`;
      await draftRef(id).create(newDraftDoc(kind, "anon-1", claimId, { baseRound: 1, fixedEmail: "hong@example.com" }));
      await H.sendClaimantEmailCode(req({ draftId: id }, "anon-1"));
      const v = await H.verifyClaimantEmail(req({ draftId: id, code: await latestCode("hong@example.com") }, "anon-1"));
      expect(v.deviceSecret).toBeNull();
    }
    expect((await db.collection("verifiedDevices").get()).size).toBe(0);
  });

  it("device use records the server id, does not extend the record, and refuses other emails / public mode", async () => {
    const { deviceSecret } = await verifiedDraft("anon-1", "a@example.com");
    const devRef = (await db.collection("verifiedDevices").get()).docs[0].ref;
    const before = (await devRef.get()).data()!;
    const id = await deviceDraft("anon-1", "A@example.com", deviceSecret!);
    const d = await draft(id);
    expect(d).toMatchObject({ emailVerifiedBy: "device", verifiedDeviceId: devRef.id, emailKey: "a@example.com" });
    expect(JSON.stringify(d)).not.toContain(deviceSecret!);
    expect((await devRef.get()).data()!.expiresAt.toMillis()).toBe(before.expiresAt.toMillis());

    const other = await H.createDraft(req({}, "anon-1"));
    expect(await errReason(H.verifyClaimantEmail(req({ draftId: other.draftId, deviceSecret, email: "b@example.com" }, "anon-1")))).toBe("device_not_recognized");
    expect(
      await errReason(H.verifyClaimantEmail(req({ draftId: other.draftId, deviceSecret, email: "a@example.com", publicDevice: true }, "anon-1"))),
    ).toBe("device_not_allowed");
    // The draft remembers public mode: a later device attempt without the flag is refused too.
    expect(await errReason(H.verifyClaimantEmail(req({ draftId: other.draftId, deviceSecret, email: "a@example.com" }, "anon-1")))).toBe("device_not_allowed");
  });

  it("switching to public device clears a device verification but keeps a code verification", async () => {
    const { deviceSecret, draftId: codeDraft } = await verifiedDraft("anon-1", "a@example.com");
    const id = await deviceDraft("anon-1", "a@example.com", deviceSecret!);
    const r = await H.setDraftPublicDevice(req({ draftId: id }, "anon-1"));
    expect(r).toEqual({ publicDevice: true, verificationCleared: true });
    const d = await draft(id);
    expect(d).toMatchObject({ publicDevice: true, emailVerifiedBy: null, emailVerifiedAt: null, verifiedDeviceId: null });
    expect(await errReason(H.getClaimantPrefill(req({ draftId: id }, "anon-1")))).toBe("email_not_verified");
    // Code verification on that draft: no device issued (public mode is sticky on the draft).
    await H.sendClaimantEmailCode(req({ draftId: id, email: "a@example.com" }, "anon-1"));
    const v = await H.verifyClaimantEmail(req({ draftId: id, code: await latestCode("a@example.com") }, "anon-1"));
    expect(v.deviceSecret).toBeNull();
    const kept = await H.setDraftPublicDevice(req({ draftId: codeDraft }, "anon-1"));
    expect(kept.verificationCleared).toBe(false);
    expect((await draft(codeDraft)).emailVerifiedBy).toBe("code");
  });

  it("a revoked (forgotten) or expired device makes prefill and submit fail with device_verification_lost", async () => {
    const { deviceSecret } = await verifiedDraft("anon-1", "a@example.com");
    const devRef = (await db.collection("verifiedDevices").get()).docs[0].ref;
    const id = await deviceDraft("anon-1", "a@example.com", deviceSecret!);
    expect(await H.getClaimantPrefill(req({ draftId: id }, "anon-1"))).toEqual({ prefill: null });
    const slotId = await upload("anon-1", id, await jpeg(5));

    await H.forgetDevice(req({ deviceSecret }, "anon-1")); // no code needed
    expect((await devRef.get()).data()!.status).toBe("revoked");
    expect(await errReason(H.getClaimantPrefill(req({ draftId: id }, "anon-1")))).toBe("device_verification_lost");
    expect(await errReason(H.submitClaim(req({ draftId: id, form: form([receipt("r1", [{ slotId }])]) }, "anon-1")))).toBe(
      "device_verification_lost",
    );
    expect((await draft(id)).lock ?? null).toBeNull();
    // forgetDevice answers the same for unknown secrets.
    expect(await H.forgetDevice(req({ deviceSecret: "x".repeat(40) }, "anon-1"))).toEqual({ forgotten: true });

    // Expired record (and a fresh verification attempt with it) is refused too.
    const fresh = await verifiedDraft("anon-2", "b@example.com");
    const id2 = await deviceDraft("anon-2", "b@example.com", fresh.deviceSecret!);
    const ref2 = (await db.collection("verifiedDevices").where("emailKey", "==", "b@example.com").get()).docs[0].ref;
    await ref2.update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    expect(await errReason(H.getClaimantPrefill(req({ draftId: id2 }, "anon-2")))).toBe("device_verification_lost");
    const id3 = await H.createDraft(req({}, "anon-2"));
    expect(await errReason(H.verifyClaimantEmail(req({ draftId: id3.draftId, deviceSecret: fresh.deviceSecret, email: "b@example.com" }, "anon-2")))).toBe(
      "device_not_recognized",
    );
  });
});

describe("revision / cancel need a code (10.3 수정·취소의 이메일 재확인)", () => {
  it("cancelClaim refuses a device-marked cancel draft before touching the claim", async () => {
    const claimId = "c_abcdefghijklmno";
    const id = "d_cancel0123456789";
    await draftRef(id).create(
      newDraftDoc("cancel", "anon-1", claimId, {
        baseRound: 1,
        fixedEmail: "hong@example.com",
        email: "hong@example.com",
        emailKey: "hong@example.com",
        emailVerifiedAt: Timestamp.now(),
        emailVerifiedBy: "device",
        verifiedDeviceId: "whatever",
      }),
    );
    const token = signToken({ p: "cancel", c: claimId, v: 1, r: 1, exp: expIn(100) });
    expect(await errReason(H.cancelClaim(req({ token, draftId: id }, "anon-1")))).toBe("email_not_verified");
    const { deviceSecret } = await verifiedDraft("anon-1", "hong@example.com");
    expect(await errReason(H.verifyClaimantEmail(req({ draftId: id, deviceSecret }, "anon-1")))).toBe("device_not_allowed");
  });
});

describe("getClaimantPrefill (10.3, Q52)", () => {
  const ago = (days: number) => Timestamp.fromMillis(Date.now() - days * 86400_000);
  async function seedClaim(id: string, over: Record<string, unknown> = {}, contact: Record<string, unknown> | null = {}) {
    await db.doc(`claims/${id}`).set({
      claimNo: "2026-0001",
      claimantEmailKey: "hong@example.com",
      submittedAt: ago(10),
      status: "cancelled",
      committeeCode: "10",
      departmentCode: "10.1",
      totalCents: 12345,
      claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", email: "hong@example.com", delivery: "mail" },
      payee: { nameEn: "OTHER PERSON" },
      entries: [],
      ...over,
    });
    if (contact) {
      await db.doc(`claims/${id}/private/contact`).set({
        claimantPhone: "408-555-1234",
        claimantAddress: { line1: "1 Main St", city: "San Jose", state: "CA", zip: "95112" },
        payeeAddress: { line1: "2 Oak Ave", line2: "Apt 3", city: "Fremont", state: "CA", zip: "94536" },
        effectiveAddress: null,
        ...contact,
      });
    }
  }

  it("returns only the allowed fields from the latest claim in the form's shape", async () => {
    await seedClaim("c_older000000001", { submittedAt: ago(20), claimant: { nameKo: "옛이름", nameEn: "OLD", email: "x", delivery: "pickup" } });
    await seedClaim("c_latest00000001");
    await seedClaim("c_otheremail0001", { claimantEmailKey: "someone@example.com", submittedAt: ago(1) });
    const { draftId } = await verifiedDraft("anon-1", "Hong@example.com");
    const r = await H.getClaimantPrefill(req({ draftId }, "anon-1"));
    expect(r).toEqual({
      prefill: {
        committeeCode: "10",
        departmentCode: "10.1",
        claimant: {
          nameKo: "홍길동",
          nameEn: "GILDONG HONG",
          phone: "408-555-1234",
          delivery: "mail",
          address: { line1: "1 Main St", line2: null, city: "San Jose", state: "CA", zip: "95112" },
        },
        payeeDiffers: true,
        payee: { nameEn: "OTHER PERSON", address: { line1: "2 Oak Ave", line2: "Apt 3", city: "Fremont", state: "CA", zip: "94536" } },
      },
    });
    expect(JSON.stringify(r)).not.toMatch(/2026-0001|12345|cancelled|c_latest/);
  });

  it("one person in several departments: the most recently submitted claim's department is used (resubmission counts)", async () => {
    await seedClaim("c_first00000001", { submittedAt: ago(30), departmentCode: "10.1" });
    await seedClaim("c_second0000001", { submittedAt: ago(5), departmentCode: "10.2" });
    const { draftId } = await verifiedDraft("anon-1", "hong@example.com");
    const r: any = await H.getClaimantPrefill(req({ draftId }, "anon-1"));
    expect(r.prefill).toMatchObject({ committeeCode: "10", departmentCode: "10.2" });
    // A resubmitted older claim (submittedAt moves to the resubmission time) becomes the latest use.
    await db.doc("claims/c_first00000001").update({ submittedAt: ago(1) });
    const r2: any = await H.getClaimantPrefill(req({ draftId }, "anon-1"));
    expect(r2.prefill).toMatchObject({ committeeCode: "10", departmentCode: "10.1" });
  });

  it("none / no contact / closed department / closed committee / 1-year boundary", async () => {
    const { draftId } = await verifiedDraft("anon-1", "hong@example.com");
    expect(await H.getClaimantPrefill(req({ draftId }, "anon-1"))).toEqual({ prefill: null });

    await seedClaim("c_tooold00000001", { submittedAt: ago(366) });
    expect(await H.getClaimantPrefill(req({ draftId }, "anon-1"))).toEqual({ prefill: null });
    await seedClaim("c_justin00000001", { submittedAt: ago(364), payee: null, departmentCode: "10.9" }, null);
    const r: any = await H.getClaimantPrefill(req({ draftId }, "anon-1"));
    expect(r.prefill).toMatchObject({ committeeCode: "10", departmentCode: null, payeeDiffers: false, payee: null });
    expect(r.prefill.claimant).toMatchObject({ phone: "", address: null });

    await db.doc("committees/10").update({ status: "closed" });
    const r2: any = await H.getClaimantPrefill(req({ draftId }, "anon-1"));
    expect(r2.prefill).toMatchObject({ committeeCode: null, departmentCode: null });
  });

  it("rejects unverified, stale, submitted-kind and foreign drafts before reading; rate-limits per session", async () => {
    await seedClaim("c_latest00000001");
    const { draftId: raw } = await H.createDraft(req({}, "anon-1"));
    expect(await errReason(H.getClaimantPrefill(req({ draftId: raw }, "anon-1")))).toBe("email_not_verified");
    const { draftId } = await verifiedDraft("anon-1", "hong@example.com");
    expect(await errReason(H.getClaimantPrefill(req({ draftId }, "anon-2")))).toBe("draft_not_owned");
    await db.doc(`drafts/${draftId}`).update({ emailVerifiedAt: Timestamp.fromMillis(Date.now() - 31 * 60_000) });
    expect(await errReason(H.getClaimantPrefill(req({ draftId }, "anon-1")))).toBe("verification_expired");
    await db.doc(`drafts/${draftId}`).update({ emailVerifiedAt: Timestamp.now() });
    for (let i = 0; i < 20; i++) await H.getClaimantPrefill(req({ draftId }, "anon-1"));
    expect(await errReason(H.getClaimantPrefill(req({ draftId }, "anon-1")))).toBe("prefill_rate_limited");
    // Counted apart from code sending: the session can still request a code.
    const { draftId: d2 } = await H.createDraft(req({}, "anon-1"));
    await H.sendClaimantEmailCode(req({ draftId: d2, email: "hong@example.com" }, "anon-1"));
  });
});
