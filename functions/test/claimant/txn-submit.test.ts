// 1.17 ② 보조 판정 through the REAL submit / resubmit / checkOwnDuplicates (design 6.8 "출처", 6.6 수정·다시 제출,
// 6.10 작성 중 본인 확인): evidence bound from the card's run covering its FULL photo set, carried on resubmit only for
// an unchanged photo set, judged in the reservation transaction; no value or HMAC in any client response.
import { beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { resetEmulators, seedActiveAccount } from "../helpers";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { expIn, signToken } from "../../src/lib/links";
import { metaKeyOf } from "../../src/duplicates/keys";
import { duplicatesHandlers } from "../../src/duplicates/handlers";
import { TXN_KEY_VERSION, type TxnIdType } from "../../src/lib/txnMatch";
import { H, form, jpeg, latestCode, receipt, req, seedOrg, upload, verifiedDraft } from "./util";

const K = metaKeyOf("2026-11-15", 12000);
let seed = 300;

beforeEach(async () => {
  await resetEmulators();
  await bucket().deleteFiles({ force: true }).catch(() => undefined);
  await seedOrg();
  await seedActiveAccount("new-life-evangelism", "dept", "10.1");
  await seedActiveAccount("evangelism-chair", "chair", "10");
  await settings("on");
});

const settings = (mode: string, types: TxnIdType[] = ["approval"], extra: object = {}) =>
  db.doc("settings/features").set({ txnMatch: mode, txnMatchTypes: types, ownDuplicateCheck: true, ...extra });

const hmacs = (approval: string, time: string) => ({ ids: { approval: `H~a~${approval}` }, time: `H~t~${time}`, card: null });

/** A done run over exactly `slotIds` (real upload generations) carrying txnServer HMACs. */
async function seedRun(draftId: string, slotIds: string[], t: ReturnType<typeof hmacs> | null) {
  const key = `r_${randomBytes(24).toString("hex")}`;
  const slots = await Promise.all(
    slotIds.map(async (slotId) => {
      const s = (await db.doc(`drafts/${draftId}/slots/${slotId}`).get()).data()!;
      const [meta] = await bucket().file(s.path).getMetadata();
      return { slotId, path: s.path as string, generation: String(meta.generation) };
    }),
  );
  await db.doc(`drafts/${draftId}/ocr/${key}`).set({
    status: "done",
    runId: "u_abcdefgh12",
    slots,
    outcome: "ok",
    result: { totalCents: 12000, receiptDate: "2026-11-15", merchant: "Costco" },
    startedAt: Timestamp.now(),
    ...(t
      ? { txnAsked: true, txnServer: { v: "txn-v1", keyVersion: TXN_KEY_VERSION, norm: "txn-norm-v1", rule: "txn-rule-v1", mode: "on", createdAt: Timestamp.now(), ...t } }
      : {}),
  });
  return key;
}

async function submitWith(uid: string, email: string, t: ReturnType<typeof hmacs> | null, o: { photos?: number; runPhotos?: number; exception?: string } = {}) {
  const { draftId } = await verifiedDraft(uid, email);
  const slots: string[] = [];
  for (let i = 0; i < (o.photos ?? 1); i++) slots.push(await upload(uid, draftId, await jpeg(seed++)));
  const runRef = await seedRun(draftId, slots.slice(0, o.runPhotos ?? slots.length), t);
  const res: any = await H.submitClaim(
    req({ draftId, form: form([{ ...receipt("r1", slots.map((slotId) => ({ slotId }))), runRef, exceptionReason: o.exception ?? null }]) }, uid),
  );
  return { draftId, res };
}

const memberOf = async (claimId: string) => (await db.doc(`receiptMetaKeys/${K}/members/${claimId}_r1`).get()).data()!;
const recordOf = async (claimId: string, round = 1) => (await db.doc(`claims/${claimId}/finance/duplicateReview`).get()).data()?.txnMatch?.[String(round)]?.r1;

describe("submit: evidence bound from the run of the card's full photo set", () => {
  it("stores HMACs on the member, auto-passes a 'low' card, flags a 'high' card; responses carry no HMAC", async () => {
    const a = await submitWith("anon-1", "a@example.com", hmacs("111", "10:00"));
    expect(a.res.ok).toBe(true);
    expect((await memberOf(a.res.claimId)).txn).toMatchObject({ v: "txn-v1", ids: { approval: "H~a~111" }, time: "H~t~10:00", card: null });

    const b = await submitWith("anon-2", "b@example.com", hmacs("222", "11:00"));
    expect(b.res.ok).toBe(true);
    expect(await recordOf(b.res.claimId)).toMatchObject({ result: "low", mode: "on", autoPassed: true, candidates: [{ claimId: a.res.claimId, receiptId: "r1" }] });
    const claimB = (await db.doc(`claims/${b.res.claimId}`).get()).data()!;
    expect(claimB.entries[0].duplicateException).toBeNull();
    expect(JSON.stringify(claimB)).not.toContain("H~");

    const c = await submitWith("anon-3", "c@example.com", hmacs("111", "10:00"));
    expect(c.res).toEqual({ ok: false, reason: "duplicate", conflicts: [{ receiptId: "r1", kind: "same_info", sameReceipt: true }] });
    // The same submission key returns the stored decision with the flag.
    const dec = (await db.collection("submitDecisions").where("draftId", "==", c.draftId).get()).docs[0].data();
    expect(dec.conflicts).toEqual([{ receiptId: "r1", kind: "same_info", sameReceipt: true }]);
    for (const r of [a.res, b.res, c.res, dec]) expect(JSON.stringify(r)).not.toContain("H~");
  });

  it("a run over only part of the photos is 모름: ② applies as before and nothing is stored", async () => {
    await submitWith("anon-1", "a@example.com", hmacs("111", "10:00"));
    const b = await submitWith("anon-2", "b@example.com", hmacs("222", "11:00"), { photos: 2, runPhotos: 1 });
    expect(b.res).toMatchObject({ ok: false, conflicts: [{ receiptId: "r1", kind: "same_info" }] });
    const ok = await submitWith("anon-3", "c@example.com", hmacs("222", "11:00"), { photos: 2, runPhotos: 1, exception: "같은 날 다른 결제였습니다 확인" });
    expect(ok.res.ok).toBe(true);
    expect((await memberOf(ok.res.claimId)).txn).toBeNull();
    expect(await recordOf(ok.res.claimId)).toMatchObject({ result: "unknown", partialReason: "no_evidence" });
  });

  it("off: nothing stored or judged; warn: no auto-pass", async () => {
    await settings("off");
    const a = await submitWith("anon-1", "a@example.com", hmacs("111", "10:00"));
    expect((await memberOf(a.res.claimId)).txn).toBeNull();
    await settings("on");
    await db.doc(`receiptMetaKeys/${K}/members/${a.res.claimId}_r1`).update({ txn: { v: "txn-v1", keyVersion: TXN_KEY_VERSION, norm: "txn-norm-v1", ...hmacs("111", "10:00") } });
    await settings("warn");
    expect((await submitWith("anon-2", "b@example.com", hmacs("222", "11:00"))).res).toMatchObject({ ok: false, reason: "duplicate" });
    await settings("off");
    expect((await submitWith("anon-3", "c@example.com", hmacs("111", "10:00"))).res.conflicts).toEqual([{ receiptId: "r1", kind: "same_info" }]);
  });
});

describe("resubmit: carry only an unchanged photo set", () => {
  const token = (c: string, r = 1) => signToken({ p: "edit", c, v: 1, r, exp: expIn(100) });
  async function revise(claimId: string, uid: string, email: string, round = 1) {
    await db.doc(`claims/${claimId}`).update({
      status: "rejected",
      assignee: null,
      currentAssigneeIds: [],
      rejection: { stage: "dept", accountId: "new-life-evangelism", authUid: "u1", holderRound: 1, holderName: "김부장", reason: "다시", at: Timestamp.now() },
    });
    const s = await H.startClaimRevision(req({ token: token(claimId, round) }, uid));
    await H.sendClaimantEmailCode(req({ draftId: s.draftId }, uid));
    await H.verifyClaimantEmail(req({ draftId: s.draftId, code: await latestCode(email) }, uid));
    return s.draftId as string;
  }

  it("all photos kept -> previous member value carried (still auto-passes); kept + new photo -> 모름", async () => {
    const a = await submitWith("anon-1", "a@example.com", hmacs("111", "10:00"));
    const b = await submitWith("anon-2", "b@example.com", hmacs("222", "11:00"));
    expect(b.res.ok).toBe(true);
    const kept = (await db.doc(`claims/${b.res.claimId}`).get()).data()!.entries[0].fileIds[0];

    const d1 = await revise(b.res.claimId, "anon-5", "b@example.com");
    const r2: any = await H.resubmitClaim(req({ draftId: d1, form: form([receipt("r1", [{ fileId: kept }])]) }, "anon-5"));
    expect(r2).toMatchObject({ ok: true, round: 2 });
    expect((await memberOf(b.res.claimId)).txn).toMatchObject({ ids: { approval: "H~a~222" } });
    expect(await recordOf(b.res.claimId, 2)).toMatchObject({ result: "low", autoPassed: true, candidates: [{ claimId: a.res.claimId, receiptId: "r1" }] });

    // Round 3: kept photo + a new photo (even with a run over the new photo) -> 모름 -> ② blocks again.
    const d2 = await revise(b.res.claimId, "anon-6", "b@example.com", 2);
    const extra = await upload("anon-6", d2, await jpeg(seed++));
    const runRef = await seedRun(d2, [extra], hmacs("333", "12:00"));
    const r3: any = await H.resubmitClaim(req({ draftId: d2, form: form([{ ...receipt("r1", [{ fileId: kept }, { slotId: extra }]), runRef }]) }, "anon-6"));
    expect(r3).toMatchObject({ ok: false, reason: "duplicate", conflicts: [{ receiptId: "r1", kind: "same_info" }] });
    expect(JSON.stringify(r3)).not.toContain("H~");
  });
});

describe("6.10 drafting check with the run evidence", () => {
  it("low and complete -> notice left out; high -> sameReceipt flag; no run -> unchanged", async () => {
    const a = await submitWith("anon-1", "me@example.com", hmacs("111", "10:00"));
    expect(a.res.ok).toBe(true);
    const { draftId } = await verifiedDraft("anon-2", "me@example.com");
    const s1 = await upload("anon-2", draftId, await jpeg(seed++));
    const s2 = await upload("anon-2", draftId, await jpeg(seed++));
    const lowRun = await seedRun(draftId, [s1], hmacs("222", "11:00"));
    const highRun = await seedRun(draftId, [s2], hmacs("111", "10:00"));
    const c = (cardId: string, extra: object) => ({ cardId, receiptDate: "2026-11-15", receiptAmount: "120.00", merchant: "Costco", noMerchant: false, ...extra });
    const res: any = await duplicatesHandlers.checkOwnDuplicates(
      req({
        draftId,
        departmentCode: "10.1",
        cards: [c("low", { runRef: lowRun, files: [{ slotId: s1 }] }), c("high", { runRef: highRun, files: [{ slotId: s2 }] }), c("none", {})],
      }, "anon-2"),
    );
    const by = Object.fromEntries(res.results.map((r: any) => [r.cardId, r]));
    expect(by.low).toMatchObject({ status: "checked", matches: [], partial: false });
    expect(by.high.matches).toEqual([expect.objectContaining({ strength: "strong", sameReceipt: true })]);
    expect(by.none.matches).toHaveLength(1);
    expect(by.none.matches[0].sameReceipt).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain("H~");
  });
});
