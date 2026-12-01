// setOcrConsent (design 6.9.1 서버의 켜기 기록과 동의 세대; 14장 15·16차 동의 세대 rows).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { setConsent, setOcrConsentDef } from "../../src/ocr/consent";
import { createDraftDef } from "../../src/claimant/drafts";
import { OCR_LIMITS, OCR_NOTICE_VERSION } from "../../src/ocr/constants";
import { IP, OH, callRaw, errReason, newDraft, newRid, req, resetAll } from "./util";

beforeEach(resetAll);
afterEach(() => vi.restoreAllMocks());

const on = (draftId: string, expectedGen: number, requestId = newRid("c"), noticeVersion = OCR_NOTICE_VERSION) =>
  ({ draftId, on: true, noticeVersion, expectedGen, requestId });
const off = (draftId: string, requestId = newRid("c")) => ({ draftId, on: false, noticeVersion: "anything", expectedGen: 999, requestId });
const consentDoc = async (draftId: string) => (await db.doc(`drafts/${draftId}/ocr/_consent`).get()).data();

describe("setOcrConsent", () => {
  it("on needs the current notice version and the current gen; every accepted request bumps the gen", async () => {
    const d = await newDraft();
    expect(await OH.setOcrConsent(req(on(d, 0, newRid(), "ocr-notice-v0")))).toMatchObject({ accepted: false, reason: "notice_outdated", on: false, consentGen: 0 });
    expect(await OH.setOcrConsent(req(on(d, 1)))).toMatchObject({ accepted: false, reason: "gen_mismatch", consentGen: 0 });
    expect(await OH.setOcrConsent(req(on(d, 0)))).toMatchObject({ accepted: true, on: true, consentGen: 1 });
    // Re-on while already on: new request -> gen and notice refreshed.
    expect(await OH.setOcrConsent(req(on(d, 1)))).toMatchObject({ accepted: true, on: true, consentGen: 2 });
    const c = await consentDoc(d);
    expect(c).toMatchObject({ on: true, noticeVersion: OCR_NOTICE_VERSION, consentGen: 2 });
    expect(Object.keys(c!).sort()).toEqual(["at", "consentGen", "lastRequestId", "noticeVersion", "on"]);
  });

  it("off is always accepted (any notice, any gen) and bumps the gen even when already off", async () => {
    const d = await newDraft();
    expect(await OH.setOcrConsent(req(off(d)))).toMatchObject({ accepted: true, on: false, consentGen: 1 });
    expect(await OH.setOcrConsent(req(off(d)))).toMatchObject({ accepted: true, on: false, consentGen: 2 });
  });

  it("a late 'on' cannot overwrite an 'off' that arrived first (off-first race, several tabs)", async () => {
    const d = await newDraft();
    // Screen sent on (gen 0) then off; off arrives first.
    expect(await OH.setOcrConsent(req(off(d)))).toMatchObject({ consentGen: 1 });
    expect(await OH.setOcrConsent(req(on(d, 0)))).toMatchObject({ accepted: false, reason: "gen_mismatch", on: false });
    // Two tabs racing "on" with the same seen gen: exactly one wins.
    const rs = await Promise.all([OH.setOcrConsent(req(on(d, 1))), OH.setOcrConsent(req(on(d, 1)))]);
    expect(rs.filter((r) => r.accepted)).toHaveLength(1);
    expect((await consentDoc(d))!.consentGen).toBe(2);
  });

  it("the same request id again writes nothing and returns the current state (off resend bumps once)", async () => {
    const d = await newDraft();
    const rid = newRid("c");
    await OH.setOcrConsent(req(off(d, rid)));
    const before = await consentDoc(d);
    expect(await OH.setOcrConsent(req(off(d, rid)))).toMatchObject({ accepted: true, consentGen: 1 });
    const after = await consentDoc(d);
    expect(after!.at.toMillis()).toBe(before!.at.toMillis());
    const r2 = newRid("c");
    await OH.setOcrConsent(req(on(d, 1, r2)));
    expect(await OH.setOcrConsent(req(on(d, 1, r2)))).toMatchObject({ accepted: true, on: true, consentGen: 2 });
  });

  it("entry limit applies to on only (UID 10 min 20); off still succeeds", async () => {
    const d = await newDraft();
    for (let i = 0; i < OCR_LIMITS.entryConsentUid; i++) {
      await setConsent("anon-1", IP, on(d, 999)); // refused for gen, but counted
    }
    expect(await setConsent("anon-1", IP, on(d, 0))).toMatchObject({ accepted: false, reason: "limited" });
    expect(await setConsent("anon-1", IP, off(d))).toMatchObject({ accepted: true, consentGen: 1 });
  });

  it("the limited answer checks ownership first (never reveals another draft's consent state)", async () => {
    const theirs = await newDraft("anon-2");
    await setConsent("anon-2", "198.51.100.9", on(theirs, 0));
    for (let i = 0; i < OCR_LIMITS.entryConsentUid; i++) await setConsent("anon-1", IP, on(theirs, 999)).catch(() => undefined);
    expect(await errReason(setConsent("anon-1", IP, on(theirs, 0)))).toBe("draft_not_owned");
  });

  it("IP entry limit (10 min 100) counts across UIDs", async () => {
    const d = await newDraft("anon-9");
    const nowMs = Date.now();
    for (let i = 0; i < OCR_LIMITS.entryConsentIp; i++) await setConsent(`u${i % 10}`, "198.51.100.1", on(d, 999), nowMs).catch(() => undefined);
    expect(await setConsent("anon-9", "198.51.100.1", on(d, 0), nowMs)).toMatchObject({ reason: "limited" });
  });

  it("owner, open, unexpired, not cleaning", async () => {
    const d = await newDraft();
    expect(await errReason(OH.setOcrConsent(req(on(d, 0), "anon-2")))).toBe("draft_not_owned");
    await db.doc(`drafts/${d}`).update({ status: "cleaning" });
    expect(await errReason(OH.setOcrConsent(req(off(d))))).toBe("draft_expired");
    await db.doc(`drafts/${d}`).update({ status: "submitted" });
    expect(await errReason(OH.setOcrConsent(req(off(d))))).toBe("draft_submitted");
    await db.doc(`drafts/${d}`).update({ status: "open", expiresAt: Timestamp.fromMillis(Date.now() - 1) });
    expect(await errReason(OH.setOcrConsent(req(on(d, 0))))).toBe("draft_expired");
    expect(await errReason(OH.setOcrConsent(req(on("d_doesnotexist01", 0))))).toBe("draft_not_found");
    expect((await db.collection(`drafts/${d}/ocr`).get()).size).toBe(0);
  });

  it("App Check is enforced by the wrapper option (even when the global mode is monitor); no secrets", async () => {
    const r = await callRaw(setOcrConsentDef.fn, { draftId: "d_doesnotexist01", on: false, noticeVersion: "x", expectedGen: 0, requestId: "c_12345678" });
    // Rejected by the App Check gate before our code (our own errors always carry details.reason).
    expect(r.status).toBe(401);
    expect(r.body.error).toEqual({ message: "Unauthenticated", status: "UNAUTHENTICATED" });
    // Contrast: a monitor-mode callable reaches our code without App Check.
    const monitor = await callRaw(createDraftDef.fn, {});
    expect(monitor.body.error.details.reason).toBe("unauthenticated");
    const bad = await callRaw(setOcrConsentDef.fn, { draftId: "d_doesnotexist01" }, { "x-firebase-appcheck": "not-a-token" });
    expect(bad.status).toBe(401);
    expect((setOcrConsentDef.fn as any).__endpoint.secretEnvironmentVariables ?? []).toEqual([]);
  });
});
