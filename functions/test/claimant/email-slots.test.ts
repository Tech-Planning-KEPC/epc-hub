import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/claims/routing", async () => (await import("./fakes")).routingModule);
vi.mock("../../src/duplicates/reserve", async () => (await import("./fakes")).reserveModule);
vi.mock("../../src/payments/eligibility", async () => (await import("./fakes")).eligibilityModule);

import { resetEmulators, fakeRequest, staffToken } from "../helpers";
import { db, Timestamp } from "../../src/lib/firebase";
import { fake } from "./fakes";
import { H, errReason, latestCode, req, upload, jpeg, verifiedDraft } from "./util";
import { acquireLock, assertLockOwned } from "../../src/claimant/lock";
import { LIMITS } from "../../src/shared/constants";

beforeEach(async () => {
  await resetEmulators();
  fake.reset();
});

describe("drafts and email verification", () => {
  it("requires an anonymous session and binds the draft to it", async () => {
    expect(await errReason(H.createDraft(fakeRequest({}, staffToken("staff-1"))))).toBe("anonymous_required");
    const { draftId } = await H.createDraft(req({}, "anon-a"));
    const d = (await db.doc(`drafts/${draftId}`).get()).data()!;
    expect(d.uid).toBe("anon-a");
    expect(d.expiresAt.toMillis() - d.createdAt.toMillis()).toBe(48 * 3600_000);
    expect(await errReason(H.sendClaimantEmailCode(req({ draftId, email: "x@example.com" }, "anon-b")))).toBe("draft_not_found");
  });

  it("verifies a 6-digit code, stores only its hash, limits attempts, and invalidates on reissue", async () => {
    const { draftId } = await H.createDraft(req({}, "anon-a"));
    await H.sendClaimantEmailCode(req({ draftId, email: "Hong@Example.com " }, "anon-a"));
    const code1 = await latestCode("Hong@Example.com");
    const d = (await db.doc(`drafts/${draftId}`).get()).data()!;
    expect(d.emailCode.hash).not.toContain(code1);
    expect(JSON.stringify(d)).not.toContain(`"${code1}"`);

    // Eligibility is not answered before verification (10.3).
    expect(await errReason(H.checkClaimantEligibility(req({ draftId }, "anon-a")))).toBe("email_not_verified");

    // Reissue: the old code no longer works.
    await H.sendClaimantEmailCode(req({ draftId, email: "Hong@Example.com" }, "anon-a"));
    const code2 = await latestCode("Hong@Example.com");
    if (code1 !== code2) {
      expect(await errReason(H.verifyClaimantEmail(req({ draftId, code: code1 }, "anon-a")))).toBe("code_wrong");
    }
    const wrong = code2 === "000000" ? "111111" : "000000";
    for (let i = 0; i < LIMITS.emailCodeMaxAttempts - (code1 !== code2 ? 1 : 0); i++) await errReason(H.verifyClaimantEmail(req({ draftId, code: wrong }, "anon-a")));
    expect(await errReason(H.verifyClaimantEmail(req({ draftId, code: code2 }, "anon-a")))).toBe("code_attempts_exceeded");

    await H.sendClaimantEmailCode(req({ draftId, email: "Hong@Example.com" }, "anon-a"));
    const ok = await H.verifyClaimantEmail(req({ draftId, code: await latestCode("Hong@Example.com") }, "anon-a"));
    expect(ok.verified).toBe(true);
    const v = (await db.doc(`drafts/${draftId}`).get()).data()!;
    expect(v.emailKey).toBe("hong@example.com");
    expect(v.emailVerifiedBy).toBe("code");
  });

  it("rate-limits code requests per session (5 per hour)", async () => {
    const { draftId } = await H.createDraft(req({}, "anon-r"));
    for (let i = 0; i < 5; i++) await H.sendClaimantEmailCode(req({ draftId, email: `r${i}@example.com` }, "anon-r"));
    expect(await errReason(H.sendClaimantEmailCode(req({ draftId, email: "r9@example.com" }, "anon-r")))).toBe("email_code_rate_limited");
  });

  it("remembers a device only when asked, pairs it with one email, and forgets it", async () => {
    const plain = await verifiedDraft("anon-a", "a@example.com");
    expect(plain.deviceSecret).toBeNull();
    const pub = await H.createDraft(req({}, "anon-a"));
    await H.sendClaimantEmailCode(req({ draftId: pub.draftId, email: "a@example.com" }, "anon-a"));
    const r = await H.verifyClaimantEmail(req({ draftId: pub.draftId, code: await latestCode("a@example.com"), rememberDevice: true, publicDevice: true }, "anon-a"));
    expect(r.deviceSecret).toBeNull(); // public-device mode cannot remember

    const remembered = await verifiedDraft("anon-a", "b@example.com", { remember: true });
    const secret = remembered.deviceSecret!;
    expect(secret).toBeTruthy();
    const devs = await db.collection("verifiedDevices").get();
    expect(devs.size).toBe(1);
    expect(JSON.stringify(devs.docs[0].data())).not.toContain(secret);

    const next = await H.createDraft(req({}, "anon-z"));
    expect(await errReason(H.verifyClaimantEmail(req({ draftId: next.draftId, deviceSecret: secret, email: "other@example.com" }, "anon-z")))).toBe(
      "device_not_recognized",
    );
    const ok = await H.verifyClaimantEmail(req({ draftId: next.draftId, deviceSecret: secret, email: "B@example.com" }, "anon-z"));
    expect(ok.verified).toBe(true);
    expect((await db.doc(`drafts/${next.draftId}`).get()).data()!.emailVerifiedBy).toBe("device");

    await H.forgetDevice(req({ deviceSecret: secret }, "anon-z"));
    const again = await H.createDraft(req({}, "anon-z"));
    expect(await errReason(H.verifyClaimantEmail(req({ draftId: again.draftId, deviceSecret: secret, email: "b@example.com" }, "anon-z")))).toBe(
      "device_not_recognized",
    );
  });

  it("answers eligibility after verification using the payments contract", async () => {
    const { draftId } = await verifiedDraft("anon-a", "a@example.com");
    expect(await H.checkClaimantEligibility(req({ draftId }, "anon-a"))).toEqual({ blocked: false });
    fake.blocked = true;
    expect(await H.checkClaimantEligibility(req({ draftId }, "anon-a"))).toEqual({ blocked: true });
  });
});

describe("upload slots", () => {
  it("creates slot docs with exactly the storage-rules contract fields", async () => {
    const { draftId } = await verifiedDraft("anon-s", "s@example.com");
    const s = await H.createUploadSlot(req({ draftId, sizeBytes: 1234, contentType: "image/jpeg" }, "anon-s"));
    expect(s.path).toBe(`uploads/anon-s/${draftId}/${s.slotId}`);
    const slot = (await db.doc(`drafts/${draftId}/slots/${s.slotId}`).get()).data()!;
    expect(slot).toMatchObject({ uid: "anon-s", draftId, maxBytes: 1234, allowedTypes: ["image/jpeg"], status: "open" });
    expect(slot.expiresAt).toBeInstanceOf(Timestamp);
    expect(slot.expiresAt.toMillis() - Date.now()).toBeGreaterThan(110 * 60_000);
  });

  it("enforces 30 files and 60MB per draft, and returns budget once per released slot", async () => {
    const { draftId } = await H.createDraft(req({}, "anon-s"));
    expect(await errReason(H.createUploadSlot(req({ draftId, sizeBytes: LIMITS.bytesPerFile + 1, contentType: "image/jpeg" }, "anon-s")))).toBe(
      "file_too_large",
    );
    const big: string[] = [];
    for (let i = 0; i < 6; i++) big.push((await H.createUploadSlot(req({ draftId, sizeBytes: LIMITS.bytesPerFile, contentType: "application/pdf" }, "anon-s"))).slotId);
    expect(await errReason(H.createUploadSlot(req({ draftId, sizeBytes: 1, contentType: "image/jpeg" }, "anon-s")))).toBe("draft_bytes_exceeded");
    await H.releaseUploadSlot(req({ draftId, slotId: big[0] }, "anon-s"));
    await H.releaseUploadSlot(req({ draftId, slotId: big[0] }, "anon-s")); // second release is a no-op
    const d = (await db.doc(`drafts/${draftId}`).get()).data()!;
    expect(d.slotCount).toBe(5);
    expect(d.slotBytes).toBe(5 * LIMITS.bytesPerFile);
    for (const id of big.slice(1)) await H.releaseUploadSlot(req({ draftId, slotId: id }, "anon-s"));
    for (let i = 0; i < 30; i++) await H.createUploadSlot(req({ draftId, sizeBytes: 10, contentType: "image/jpeg" }, "anon-s"));
    expect(await errReason(H.createUploadSlot(req({ draftId, sizeBytes: 10, contentType: "image/jpeg" }, "anon-s")))).toBe("too_many_files");
  });

  it("refuses slot changes while a submit lock is held, and a stale lock cannot commit", async () => {
    const { draftId } = await verifiedDraft("anon-l", "l@example.com");
    const slotId = await upload("anon-l", draftId, await jpeg(3));
    const lock = await acquireLock("anon-l", draftId, ["new"]);
    if ("submitted" in lock) throw new Error("unexpected");
    expect(lock.slots.has(slotId)).toBe(true);
    expect(await errReason(H.createUploadSlot(req({ draftId, sizeBytes: 10, contentType: "image/jpeg" }, "anon-l")))).toBe("submit_in_progress");
    expect(await errReason(H.releaseUploadSlot(req({ draftId, slotId }, "anon-l")))).toBe("submit_in_progress");
    expect(await errReason(acquireLock("anon-l", draftId, ["new"]))).toBe("submit_in_progress");

    // Expired lock (a late run) or a changed version must not commit.
    const d = (await db.doc(`drafts/${draftId}`).get()).data() as any;
    expect(() => assertLockOwned(d, lock.lockId, lock.version)).not.toThrow();
    expect(() => assertLockOwned({ ...d, version: d.version + 1 }, lock.lockId, lock.version)).toThrow(/draft_changed/);
    expect(() => assertLockOwned({ ...d, lock: { ...d.lock, expiresAt: Timestamp.fromMillis(Date.now() - 1) } }, lock.lockId, lock.version)).toThrow(
      /submit_lock_lost/,
    );
    expect(() => assertLockOwned(d, "l_other", lock.version)).toThrow(/submit_lock_lost/);
  });
});
