// createDraft idempotency (8.1 첫 화면), the "cleaning" draft state on claimant paths (6.9.8 step 2), and the submit
// commit recovery order (6.9.7 통계가 제출을 막지 않게 (복구 순서), 14장 제출 복구 rows that apply without OCR).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/claims/routing", async () => (await import("./fakes")).routingModule);
vi.mock("../../src/duplicates/reserve", async () => (await import("./fakes")).reserveModule);
vi.mock("../../src/payments/eligibility", async () => (await import("./fakes")).eligibilityModule);

import { HttpsError } from "firebase-functions/v2/https";
import { resetEmulators } from "../helpers";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { expIn, signToken } from "../../src/lib/links";
import { releaseLock } from "../../src/claimant/lock";
import { isTechnicalError } from "../../src/claimant/recovery";
import { fake } from "./fakes";
import { H, errReason, form, jpeg, latestCode, receipt, req, seedOrg, submitSimple, upload, verifiedDraft } from "./util";

beforeEach(async () => {
  await resetEmulators();
  fake.reset();
  await bucket().deleteFiles({ force: true }).catch(() => undefined);
  await seedOrg();
});
afterEach(() => vi.restoreAllMocks());

const PRID = "p_abcdefghij0123";

describe("createDraft prepare-request id (8.1)", () => {
  it("same anonymous UID + request id returns the same draft; another id or UID makes a new one", async () => {
    const a = await H.createDraft(req({ prepareRequestId: PRID }, "anon-1"));
    const b = await H.createDraft(req({ prepareRequestId: PRID }, "anon-1"));
    expect(b.draftId).toBe(a.draftId);
    expect(b.reused).toBe(true);
    const c = await H.createDraft(req({ prepareRequestId: "p_other0123456" }, "anon-1"));
    expect(c.draftId).not.toBe(a.draftId);
    const d = await H.createDraft(req({ prepareRequestId: PRID }, "anon-2"));
    expect(d.draftId).not.toBe(a.draftId);
    // Without an id (older screens) every call makes a new draft.
    const e1 = await H.createDraft(req({}, "anon-3"));
    const e2 = await H.createDraft(req({}, "anon-3"));
    expect(e1.draftId).not.toBe(e2.draftId);
  });

  it("two concurrent calls with the same id create exactly one draft", async () => {
    const rs = await Promise.all([1, 2, 3].map(() => H.createDraft(req({ prepareRequestId: PRID }, "anon-1"))));
    expect(new Set(rs.map((r) => r.draftId)).size).toBe(1);
    expect((await db.collection("drafts").where("uid", "==", "anon-1").get()).size).toBe(1);
    expect((await db.collection("draftRequests").get()).size).toBe(1);
  });

  it("does not hand back a draft that was submitted, expired, or is being cleaned", async () => {
    const a = await H.createDraft(req({ prepareRequestId: PRID }, "anon-1"));
    await db.doc(`drafts/${a.draftId}`).update({ status: "cleaning" });
    const b = await H.createDraft(req({ prepareRequestId: PRID }, "anon-1"));
    expect(b.draftId).not.toBe(a.draftId);
    await db.doc(`drafts/${b.draftId}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    const c = await H.createDraft(req({ prepareRequestId: PRID }, "anon-1"));
    expect(c.draftId).not.toBe(b.draftId);
    const again = await H.createDraft(req({ prepareRequestId: PRID }, "anon-1"));
    expect(again.draftId).toBe(c.draftId);
  });

  it("rejects malformed request ids", async () => {
    expect(await errReason(H.createDraft(req({ prepareRequestId: "../x" }, "anon-1")))).toMatch(/invalid/);
  });
});

describe("cleaning drafts are refused everywhere (6.9.8 step 2)", () => {
  it("slots, email code, verification, submit, duplicates check, eligibility; lock release writes nothing", async () => {
    const { draftId } = await verifiedDraft("anon-1", "clean@example.com");
    const slotId = await upload("anon-1", draftId, await jpeg(41));
    await db.doc(`drafts/${draftId}`).update({ status: "cleaning", lock: { lockId: "l_x", version: 1, expiresAt: Timestamp.fromMillis(Date.now() - 1) } });

    expect(await errReason(H.createUploadSlot(req({ draftId, sizeBytes: 100, contentType: "image/jpeg" }, "anon-1")))).toBe("draft_expired");
    expect(await errReason(H.releaseUploadSlot(req({ draftId, slotId }, "anon-1")))).toBe("draft_expired");
    expect(await errReason(H.sendClaimantEmailCode(req({ draftId, email: "clean@example.com" }, "anon-1")))).toBe("draft_expired");
    expect(await errReason(H.verifyClaimantEmail(req({ draftId, code: "123456" }, "anon-1")))).toBe("draft_expired");
    expect(await errReason(H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId }])]) }, "anon-1")))).toBe("draft_expired");
    expect(await errReason(H.checkClaimantEligibility(req({ draftId }, "anon-1")))).toBe("draft_expired");

    await releaseLock(draftId, "l_x");
    expect((await db.doc(`drafts/${draftId}`).get()).data()!.lock).not.toBeNull();
  });

  it("a submitted draft re-call returns the claim until cleaning starts, then is refused", async () => {
    const { draftId, slotId, res } = await submitSimple("anon-1", "s@example.com", 42);
    const f = form([receipt("r1", [{ slotId }])]);
    expect(await H.submitClaim(req({ draftId, form: f }, "anon-1"))).toEqual(res);
    await db.doc(`drafts/${draftId}`).update({ status: "cleaning" });
    expect(await errReason(H.submitClaim(req({ draftId, form: f }, "anon-1")))).toBe("draft_expired");
  });

  it("revision drafts: getClaimForEdit and resubmit refused; a new revision does not touch the cleaning draft", async () => {
    const { claimId } = await rejectedClaim();
    const s = await startVerified(claimId, "anon-2");
    await db.doc(`drafts/${s.draftId}`).update({ status: "cleaning" });
    expect(await errReason(H.getClaimForEdit(req({ draftId: s.draftId }, "anon-2")))).toBe("draft_expired");
    expect(await errReason(H.updateRevisionFiles(req({ draftId: s.draftId, keptFileIds: [] }, "anon-2")))).toBe("draft_expired");
    expect(await errReason(H.resubmitClaim(req({ draftId: s.draftId, form: form([receipt("r1", [{ slotId: "s_aaaaaaaaaa" }])]) }, "anon-2")))).toBe(
      "draft_expired",
    );
    const s2 = await H.startClaimRevision(req({ token: token("edit", claimId) }, "anon-2"));
    expect(s2.draftId).not.toBe(s.draftId);
    expect((await db.doc(`drafts/${s.draftId}`).get()).data()!.status).toBe("cleaning");
  });
});

// ---------- recovery ----------

const token = (p: string, c: string, v = 1, r = 1) => signToken({ p, c, v, r, exp: expIn(100) });

async function rejectedClaim(uid = "anon-1", email = "hong@example.com") {
  const { draftId } = await verifiedDraft(uid, email);
  const a = await upload(uid, draftId, await jpeg(51));
  const res: any = await H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId: a }])]) }, uid));
  if (!res.ok) throw new Error(JSON.stringify(res));
  await db.doc(`claims/${res.claimId}`).update({
    status: "rejected",
    assignee: null,
    currentAssigneeIds: [],
    rejection: { stage: "dept", accountId: "new-life-evangelism", authUid: "u1", holderRound: 1, holderName: "김부장", reason: "다시", at: Timestamp.now() },
  });
  return { claimId: res.claimId as string };
}

async function startVerified(claimId: string, uid: string) {
  const s = await H.startClaimRevision(req({ token: token("edit", claimId) }, uid));
  await H.sendClaimantEmailCode(req({ draftId: s.draftId }, uid));
  await H.verifyClaimantEmail(req({ draftId: s.draftId, code: await latestCode("hong@example.com") }, uid));
  return s;
}

const aborted = () => Object.assign(new Error("10 ABORTED: Too much contention on these documents."), { code: 10 });

/**
 * Make the `nth` db.runTransaction call of the next submit end with a technical error. "after": the transaction
 * really commits and only the response is lost. "before": nothing is committed. `hook` runs before the error.
 * In submitClaim/resubmitClaim, call 1 takes the lock and call 2 is the commit.
 */
function technicalErrorOn(nth: number, how: "after" | "before", hook?: () => Promise<void>) {
  const real = db.runTransaction.bind(db) as (...a: any[]) => Promise<any>;
  let n = 0;
  const calls: number[] = [];
  vi.spyOn(db, "runTransaction").mockImplementation((async (fn: any, opts?: any) => {
    n++;
    calls.push(n);
    if (n !== nth) return real(fn, opts);
    if (how === "after") await real(fn, opts);
    await hook?.();
    throw aborted();
  }) as any);
  return calls;
}

async function claimObjects() {
  const [files] = await bucket().getFiles({ prefix: "claims/" });
  return files.map((f) => f.name);
}

describe("submit recovery order (6.9.7)", () => {
  it("classifies technical vs business errors", () => {
    expect(isTechnicalError(aborted())).toBe(true);
    expect(isTechnicalError(Object.assign(new Error("x"), { code: 4 }))).toBe(true);
    expect(isTechnicalError(Object.assign(new Error("x"), { code: 14 }))).toBe(true);
    expect(isTechnicalError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
    expect(isTechnicalError(new HttpsError("failed-precondition", "x"))).toBe(false);
    expect(isTechnicalError(new HttpsError("aborted", "x"))).toBe(false);
    expect(isTechnicalError(Object.assign(new Error("x"), { code: 6 }))).toBe(false);
    expect(isTechnicalError(new TypeError("bug"))).toBe(false);
  });

  it("commit succeeded but the response was lost: returns that claim, no second claim or mail", async () => {
    const { draftId } = await verifiedDraft("anon-1", "lost@example.com");
    const slotId = await upload("anon-1", draftId, await jpeg(61));
    technicalErrorOn(2, "after");
    const r = await H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId }])]) }, "anon-1"));
    vi.restoreAllMocks();
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect((await db.collection("claims").get()).size).toBe(1);
    expect((await db.collection("mailEvents").where("type", "==", "claim_received").get()).size).toBe(1);
    expect((await db.collection(`claims/${r.claimId}/events`).get()).size).toBe(1);
    const claim = (await db.doc(`claims/${r.claimId}`).get()).data()!;
    expect(r).toEqual({ ok: true, claimId: r.claimId, claimNo: claim.claimNo, round: 1 });
    expect((await db.doc(`drafts/${draftId}`).get()).data()).toMatchObject({ status: "submitted", lock: null });
    // The committed copy is kept; the upload original is removed after success.
    const committed = (await db.collection(`claims/${r.claimId}/files`).get()).docs.map((d) => d.data().path);
    expect(await claimObjects()).toEqual(committed);
  });

  it("nothing committed and the lock is intact: commits again in the same call", async () => {
    const { draftId } = await verifiedDraft("anon-1", "retry@example.com");
    const slotId = await upload("anon-1", draftId, await jpeg(62));
    const calls = technicalErrorOn(2, "before");
    const r = await H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId }])]) }, "anon-1"));
    expect(calls.length).toBe(3); // lock, failed commit, recovery commit
    vi.restoreAllMocks();
    expect(r.ok).toBe(true);
    expect((await db.collection("claims").get()).size).toBe(1);
    const dec = await db.collection("submitDecisions").get();
    expect(dec.docs.map((d) => d.data().result)).toEqual(["accepted"]);
  });

  it("lock expired or draft version changed meanwhile: no commit, submit fails, copies are kept for cleanup", async () => {
    const { draftId } = await verifiedDraft("anon-1", "gone@example.com");
    const slotId = await upload("anon-1", draftId, await jpeg(63));
    technicalErrorOn(2, "before", async () => {
      await db.doc(`drafts/${draftId}`).update({ "lock.expiresAt": Timestamp.fromMillis(Date.now() - 1000) });
    });
    expect(await errReason(H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId }])]) }, "anon-1")))).toBe("submit_lock_lost");
    vi.restoreAllMocks();
    expect((await db.collection("claims").get()).size).toBe(0);
    expect((await claimObjects()).length).toBe(1); // undetermined result: the call deletes nothing
    expect((await db.doc(`drafts/${draftId}`).get()).data()!.status).toBe("open");

    technicalErrorOn(2, "before", async () => {
      const d = (await db.doc(`drafts/${draftId}`).get()).data()!;
      await db.doc(`drafts/${draftId}`).update({ version: d.version + 1 });
    });
    expect(await errReason(H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId }])]) }, "anon-1")))).toBe("draft_changed");
    vi.restoreAllMocks();
    expect((await db.collection("claims").get()).size).toBe(0);
    // The screen submits again with a new lock and succeeds.
    expect((await H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId }])]) }, "anon-1"))).ok).toBe(true);
  });

  it("a committed rejection whose response was lost is returned without charging again (before the lock check)", async () => {
    await submitSimple("anon-0", "first@example.com", 64);
    const { draftId } = await verifiedDraft("anon-1", "dup@example.com");
    const slotId = await upload("anon-1", draftId, await jpeg(65));
    const f = form([receipt("r1", [{ slotId }])]);
    technicalErrorOn(2, "after");
    const r = await H.submitClaim(req({ draftId, form: f }, "anon-1"));
    vi.restoreAllMocks();
    expect(r).toEqual({ ok: false, reason: "duplicate", conflicts: [{ receiptId: "r1", kind: "same_info" }] });
    const d = (await db.doc(`drafts/${draftId}`).get()).data()!;
    expect(d).toMatchObject({ status: "open", lock: null, rejectCount: 1 });
    const counters = (await db.collection("claimantLimits").get()).docs
      .filter((x) => /^(email|ip|church)_/.test(x.id))
      .map((x) => x.data().count);
    expect(counters).toEqual([1, 1, 1]);
    // The rejected run's copies were deleted (the outcome is known).
    const committed = (await db.collectionGroup("files").get()).docs.map((x) => x.data().path);
    expect((await claimObjects()).sort()).toEqual(committed.sort());
  });

  it("A's rejection committed and lost, another tab's B succeeds meanwhile: A's recovery returns A's rejection", async () => {
    await submitSimple("anon-0", "first@example.com", 66);
    const { draftId } = await verifiedDraft("anon-1", "tabs@example.com");
    const slotId = await upload("anon-1", draftId, await jpeg(67));
    const fa = form([receipt("r1", [{ slotId }])]);
    const fb = form([receipt("r1", [{ slotId }], { exceptionReason: "같은 날 두 번 결제했습니다" })]);
    let b: any;
    technicalErrorOn(2, "after", async () => {
      b = await H.submitClaim(req({ draftId, form: fb }, "anon-1"));
    });
    const a = await H.submitClaim(req({ draftId, form: fa }, "anon-1"));
    vi.restoreAllMocks();
    expect(b.ok).toBe(true);
    expect(a).toEqual({ ok: false, reason: "duplicate", conflicts: [{ receiptId: "r1", kind: "same_info" }] });
    expect((await db.doc(`drafts/${draftId}`).get()).data()!.rejectCount).toBe(1);
    // A plain re-call (not recovery) on the submitted draft keeps returning the existing claim.
    expect(await H.submitClaim(req({ draftId, form: fa }, "anon-1"))).toEqual(b);
  });

  it("business errors are not recovered (normal outcome, lock released at once)", async () => {
    const { draftId } = await verifiedDraft("anon-1", "biz@example.com");
    const slotId = await upload("anon-1", draftId, await jpeg(68));
    const calls = technicalErrorOn(99, "before");
    expect(await errReason(H.submitClaim(req({ draftId, form: { ...form([receipt("r1", [{ slotId }])]), departmentCode: "10.9" } }, "anon-1")))).toBe(
      "department_closed",
    );
    expect(calls.length).toBe(2); // lock + commit, no recovery transaction
    expect((await db.doc(`drafts/${draftId}`).get()).data()!.lock).toBeNull();
  });

  it("resubmit: commit succeeded but response lost returns the new round once; lock intact re-commits", async () => {
    const { claimId } = await rejectedClaim();
    const s = await startVerified(claimId, "anon-2");
    const c = await upload("anon-2", s.draftId, await jpeg(69));
    const f = form([receipt("r9", [{ slotId: c }], { merchant: "Ranch 99" })]);
    technicalErrorOn(2, "after");
    const r = await H.resubmitClaim(req({ draftId: s.draftId, form: f }, "anon-2"));
    vi.restoreAllMocks();
    expect(r).toMatchObject({ ok: true, claimId, round: 2 });
    const events = (await db.collection(`claims/${claimId}/events`).get()).docs.map((d) => d.data().type).sort();
    expect(events).toEqual(["resubmitted", "submitted"]);
    expect((await db.doc(`claims/${claimId}`).get()).data()!.round).toBe(2);

    // Second rejection, new revision, technical error before commit with the lock intact: recovered in the call.
    await db.doc(`claims/${claimId}`).update({
      status: "rejected",
      rejection: { stage: "dept", accountId: "new-life-evangelism", authUid: "u1", holderRound: 1, holderName: "김부장", reason: "또", at: Timestamp.now() },
    });
    const s2 = await H.startClaimRevision(req({ token: token("edit", claimId, 1, 2) }, "anon-2"));
    await H.sendClaimantEmailCode(req({ draftId: s2.draftId }, "anon-2"));
    await H.verifyClaimantEmail(req({ draftId: s2.draftId, code: await latestCode("hong@example.com") }, "anon-2"));
    const d2 = await upload("anon-2", s2.draftId, await jpeg(70));
    technicalErrorOn(2, "before");
    const r2 = await H.resubmitClaim(req({ draftId: s2.draftId, form: form([receipt("r10", [{ slotId: d2 }], { merchant: "H Mart" })]) }, "anon-2"));
    vi.restoreAllMocks();
    expect(r2).toMatchObject({ ok: true, claimId, round: 3 });
  });
});
