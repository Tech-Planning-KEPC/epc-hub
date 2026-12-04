import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { normalizeLoginId, loginIdKey } from "../../src/accounts/loginIds";
import { approveClaimDef, rejectClaimDef } from "../../src/claims/approve";
import { adminReassignDef, adminRejectQueuedDef, adminRestoreCancelledClaimDef } from "../../src/claims/admin";
import { listClaimEventsDef } from "../../src/claims/read";
import { getClaimApprovalResumeDef, prepareClaimApprovalDef, prepareUnsignedClaimApprovalDef } from "../../src/signatures/approval";
import { getClaimApprovalProofsDef } from "../../src/signatures/proofs";
import { enqueueSignatureOutageReminder, getClaimApprovalModeDef, setClaimApprovalModeDef } from "../../src/signatures/mode";
import { holderRevocationRef } from "../../src/signatures/lifecycle";
import { signatureSubjectHash } from "../../src/signatures/ledger";
import { signatureCountRef, signatureLibraryRef } from "../../src/signatures/libraryData";
import { listMySignaturesDef } from "../../src/signatures/library";
import { sha256Hex } from "../../src/lib/links";
import { pacificDate } from "../../src/shared/time";
import { resetEmulators, seedActiveAccount } from "../helpers";
import { as, asAdmin, getClaim, mailEventsOf, makeClaim, reason, seedOrg } from "../claims/fixtures";

let u: Awaited<ReturnType<typeof seedOrg>>;
let pngBase64: string;
const deptAccount = "training-support";
const fixtureSignatureId = randomUUID();
const signatureFixture = (accountId: string) => signatureLibraryRef(accountId, 1, fixtureSignatureId);
const resumeTarget = (claimId: string, overrides = {}) => ({
  claimId,
  round: 1,
  stage: "dept",
  restoreNo: 0,
  assignmentVersion: 0,
  accountId: deptAccount,
  holderRound: 1,
  ...overrides,
});
const resume = (uid: string, claimId: string, overrides = {}) =>
  getClaimApprovalResumeDef.handler(as(uid, resumeTarget(claimId, overrides)));
const prepare = (uid: string, claimId: string, stage: "dept" | "chair" = "dept", round = 1) =>
  prepareClaimApprovalDef.handler(as(uid, { claimId, stage, round, source: { kind: "direct", pngBase64 } }));
const unsigned = (uid: string, claimId: string, stage: "dept" | "chair" = "dept") => prepareUnsignedClaimApprovalDef.handler(as(uid, { claimId, stage, round: 1 }));
const approve = (uid: string, claimId: string, stage: "dept" | "chair", operationId?: string) =>
  approveClaimDef.handler(as(uid, { claimId, stage, round: 1, operationId }));
const proof = (uid: string, claimId: string, stage: "dept" | "chair", kind: "status" | "image" | "contact", round = 1, restoreNo = 0) =>
  getClaimApprovalProofsDef.handler((uid === u.admin ? asAdmin : as)(uid, { claimId, stage, kind, round, restoreNo }));
const setMode = (mode: "required" | "outage", expectedGeneration: number, uid = u.admin) =>
  setClaimApprovalModeDef.handler(asAdmin(uid, { mode, expectedGeneration, reason: "합성 서명 승인 시험용 전환" }));

beforeEach(async () => {
  await resetEmulators();
  u = await seedOrg();
  if (!pngBase64) {
    const rgba = Buffer.alloc(120 * 40 * 4);
    for (let x = 10; x < 110; x++) {
      const y = 20 + Math.round(8 * Math.sin(x / 7));
      for (let dy = -2; dy <= 2; dy++) rgba[(x + (y + dy) * 120) * 4 + 3] = 255;
    }
    pngBase64 = (await sharp(rgba, { raw: { width: 120, height: 40, channels: 4 } }).png().toBuffer()).toString("base64");
  }
  const png = Buffer.from(pngBase64, "base64");
  await Promise.all([deptAccount, "evangelism-chair", "vision-chair"].map((accountId) => signatureFixture(accountId).set({
    png, hash: sha256Hex(png), createdAt: Timestamp.now(),
  })));
});
afterEach(() => vi.unstubAllEnvs());

async function notify(id: string, fields: Record<string, unknown>) {
  await db.doc(`users/${deptAccount}/notifyEmails/${id}`).set({ status: "verified", verifiedAt: Timestamp.now(), ...fields });
}

async function deptSigned(claimId: string, uid = u.training) {
  const operation = await prepare(uid, claimId);
  await approve(uid, claimId, "dept", operation.operationId);
  return operation;
}

describe("Q70 approval proof and mode integration", () => {
  it("stores exactly one signed proof and separates restricted image and contact views", async () => {
    const claimId = await makeClaim("10.2");
    await setMode("required", 0);
    const verifiedAt = Timestamp.now();
    await Promise.all([
      notify("b", { email: "b@example.com", verifiedAt }),
      notify("a", { email: "a@example.com", verifiedAt }),
      notify("login", { email: "login@example.com", loginMail: true }),
      notify("temp", { email: "tech-planning+trial@kepc.org", verifiedAt: Timestamp.fromMillis(Date.now() + 1000) }),
      db.doc(`users/${deptAccount}`).update({ holderPhone: "415-555-0100" }),
    ]);
    expect(await reason(approve(u.training, claimId, "dept"))).toBe("signature_prepare_required");
    expect(await reason(prepare(u.literature, claimId))).toBe("not_assignee");
    const signed = await prepare(u.training, claimId);
    expect(signed.contact).toMatchObject({ email: "a@example.com", emailSource: "notification", phone: "415-555-0100" });
    const results = await Promise.all([approve(u.training, claimId, "dept", signed.operationId), approve(u.training, claimId, "dept", signed.operationId)]);
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ status: "chair_review" }), expect.objectContaining({ alreadyApproved: true })]));
    const ref = db.doc(`claims/${claimId}`);
    const snapshots = await ref.collection("approvalProofs").get();
    expect(snapshots.docs.map((d) => d.id)).toEqual(["1_0_dept"]);
    expect(snapshots.docs[0].data()).toMatchObject({ accountId: deptAccount, holderRound: 1, mode: "required" });
    expect((await db.doc(`signatureOperations/${signed.operationId}`).get()).data()).not.toHaveProperty("png");
    const raw = JSON.stringify((await ref.get()).data());
    expect(raw).not.toContain("415-555-0100");
    expect(raw).not.toContain("a@example.com");
    expect(raw).not.toContain("proofId");
    expect(raw).not.toContain("1_0_dept");
    await expect(proof(u.training, claimId, "dept", "image")).resolves.toMatchObject({ pngBase64: signed.pngBase64, status: "signed" });
    const chair = await proof(u.evChair, claimId, "dept", "contact");
    expect(chair).toMatchObject({ status: "signed", contact: { email: "a@example.com" } });
    expect(chair).not.toHaveProperty("pngBase64");
    await expect(proof(u.finance, claimId, "dept", "contact")).resolves.toEqual({ status: "unavailable" });
    await expect(proof(u.admin, claimId, "dept", "status")).resolves.toMatchObject({ status: "signed", allowed: false });
    const chairOp = await prepare(u.evChair, claimId, "chair");
    await approve(u.evChair, claimId, "chair", chairOp.operationId);
    await expect(proof(u.finance, claimId, "dept", "image")).resolves.toMatchObject({ status: "signed", pngBase64: signed.pngBase64 });
    const visible = await listClaimEventsDef.handler(as(u.finance, { claimId }));
    const approval = visible.events.find((e) => e.type === "approved");
    expect(approval?.details).toEqual({ restoreNo: 0 });
  });

  it("invalidates preparations across mode generations and only returns completion to the same holder after a new login", async () => {
    const id = await makeClaim("10.2");
    expect(await reason(setMode("outage", 0))).toBe("signature_mode_transition");
    expect(await reason(setMode("required", 0, u.training))).toBe("wrong_account_type");
    await setMode("required", 0);
    const old = await prepare(u.training, id);
    await setMode("outage", 1);
    expect(await reason(setMode("required", 1))).toBe("signature_mode_changed");
    expect(await reason(approve(u.training, id, "dept", old.operationId))).toBe("signature_mode_changed");
    const outage = await unsigned(u.training, id);
    expect(outage).toMatchObject({ mode: "outage", contact: { email: null, phone: null } });
    expect(outage).not.toHaveProperty("pngBase64");
    await approve(u.training, id, "dept", outage.operationId);
    const at = Date.now();
    const jobCtx = { nowMs: at, today: pacificDate(new Date(at)) };
    await expect(enqueueSignatureOutageReminder(jobCtx)).resolves.toEqual({ enqueued: true });
    await expect(enqueueSignatureOutageReminder(jobCtx)).resolves.toEqual({ enqueued: false });
    expect((await mailEventsOf("signature_outage_reminder"))[0].data).toMatchObject({ generation: 2, unsignedApprovals: 1 });
    await setMode("required", 2);
    await expect(approve(u.training, id, "dept", outage.operationId)).resolves.toMatchObject({ alreadyApproved: true });
    const newUid = "password-replacement";
    await db.doc(`authAccounts/${newUid}`).set((await db.doc(`authAccounts/${u.training}`).get()).data()!);
    await db.doc(`users/${deptAccount}`).update({ authUid: newUid });
    await expect(approve(newUid, id, "dept", outage.operationId)).resolves.toEqual({ alreadyApproved: true, approvedAt: expect.any(Number) });
    expect(await reason(approve(u.training, id, "dept", outage.operationId))).toBe("login_not_active");
    await expect(proof(u.evChair, id, "dept", "image")).resolves.toEqual({ status: "unavailable" });
    await expect(proof(u.evChair, id, "dept", "contact")).resolves.toMatchObject({ status: "outage", contact: { email: null, phone: null } });
  });

  it("requires a usable registration for direct preparation and commit but preserves completed receipts", async () => {
    const id = await makeClaim("10.2");
    await setMode("required", 0);
    const registered = signatureFixture(deptAccount);
    const snapshot = await registered.get();
    await registered.delete();
    await signatureCountRef(deptAccount, 1).set({ count: 1 });
    expect(await reason(prepare(u.training, id))).toBe("signature_registration_required");
    await registered.set({ ...snapshot.data(), hash: "incorrect" });
    await expect(listMySignaturesDef.handler(as(u.training, {}))).resolves.toMatchObject({ items: [], canAdd: true });
    expect(await reason(prepare(u.training, id))).toBe("signature_registration_required");
    await registered.set(snapshot.data()!);
    const operation = await prepare(u.training, id);
    await registered.update({ deletionPending: true });
    expect(await reason(approve(u.training, id, "dept", operation.operationId))).toBe("signature_registration_required");
    expect((await getClaim(id)).status).toBe("dept_review");
    const restoreBlock = db.doc(`signatureRestoreBlocks/${signatureSubjectHash("saved", deptAccount, 1, fixtureSignatureId)}`);
    await registered.update({ deletionPending: false });
    await restoreBlock.set({ reason: "journal_confirmed" });
    expect(await reason(prepare(u.training, id))).toBe("signature_registration_required");
    await restoreBlock.delete();
    await approve(u.training, id, "dept", operation.operationId);
    await registered.delete();
    await expect(approve(u.training, id, "dept", operation.operationId)).resolves.toMatchObject({ alreadyApproved: true });
  });

  it("revalidates approval continuation against the current holder, turn, assignment and mode", async () => {
    const id = await makeClaim("10.2");
    await expect(resume(u.training, id)).resolves.toEqual({ mode: "legacy", generation: 0, restoreHold: false });
    await setMode("required", 0);
    await expect(resume(u.training, id)).resolves.toEqual({ mode: "required", generation: 1, restoreHold: false });
    expect(await reason(resume(u.training, id, { round: 2 }))).toBe("claim_changed");
    expect(await reason(resume(u.training, id, { stage: "chair" }))).toBe("claim_changed");
    expect(await reason(resume(u.training, id, { restoreNo: 1 }))).toBe("signature_preparation_stale");
    expect(await reason(resume(u.training, id, { assignmentVersion: 1 }))).toBe("signature_preparation_stale");
    expect(await reason(resume(u.training, id, { holderRound: 2 }))).toBe("signature_preparation_stale");
    expect(await reason(resume(u.literature, id, { accountId: "literature" }))).toBe("not_assignee");
    await db.doc("departments/10.2").update({
      redirect: { kind: "delegation", toId: "literature", endsAt: Timestamp.fromMillis(Date.now() + 60_000) },
    });
    expect(await reason(resume(u.training, id))).toBe("delegated_away");
    await db.doc("departments/10.2").update({ redirect: null });
    await setMode("outage", 1);
    await expect(resume(u.training, id)).resolves.toEqual({ mode: "outage", generation: 2, restoreHold: false });
    vi.stubEnv("SIGNATURE_RESTORE_HOLD", "1");
    expect(await reason(resume(u.training, id))).toBe("signature_restore_hold");
  });

  it("uses formal legacy role addresses or a matching active alias and rejects changed contact or deleted saved signatures", async () => {
    const id = await makeClaim("10.2");
    await setMode("required", 0);
    const user = db.doc(`users/${deptAccount}`);
    await user.update({ loginId: "role@example.com" });
    await expect(prepare(u.training, id)).resolves.toMatchObject({ contact: { email: "role@example.com", emailSource: "role" } });
    const email = normalizeLoginId("personal@example.com")!;
    const keyHash = loginIdKey(email);
    const reservation = db.doc(`loginIds/${keyHash}`);
    await user.update({ loginId: "tech-planning+temporary@kepc.org", loginAlias: { email, keyHash, reservationId: "pair", holderRound: 1 } });
    await reservation.set({ accountId: deptAccount, holderRound: 1, email, reservationId: "other", kind: "alias", state: "active" });
    await expect(prepare(u.training, id)).resolves.toMatchObject({ contact: { email: null } });
    await reservation.update({ reservationId: "pair" });
    const prepareAlias = await prepare(u.training, id);
    expect(prepareAlias.contact).toMatchObject({ email, emailSource: "personal" });
    await notify("new", { email: "changed@example.com" });
    expect(await reason(approve(u.training, id, "dept", prepareAlias.operationId))).toBe("signature_contact_changed");
    const signatureId = randomUUID();
    const png = Buffer.from(prepareAlias.pngBase64!, "base64");
    const saving = signatureLibraryRef(deptAccount, 1, signatureId);
    await saving.set({ png, hash: sha256Hex(png) });
    const saved = await prepareClaimApprovalDef.handler(as(u.training, { claimId: id, stage: "dept", round: 1, source: { kind: "saved", signatureId } }));
    await saving.update({ deletionPending: true });
    expect(await reason(approve(u.training, id, "dept", saved.operationId))).toBe("signature_saved_missing");
  });

  it("retains a committed proof when its original library signature is deleted and blocked on restore", async () => {
    const claimId = await makeClaim("10.2");
    await setMode("required", 0);
    const signatureId = randomUUID();
    const png = Buffer.from((await prepare(u.training, claimId)).pngBase64!, "base64");
    const item = signatureLibraryRef(deptAccount, 1, signatureId);
    await item.set({ png, hash: sha256Hex(png) });
    const saved = await prepareClaimApprovalDef.handler(as(u.training, {
      claimId, stage: "dept", round: 1, source: { kind: "saved", signatureId },
    }));
    await approve(u.training, claimId, "dept", saved.operationId);
    await item.delete();
    await db.doc(`signatureRestoreBlocks/${signatureSubjectHash("saved", deptAccount, 1, signatureId)}`)
      .set({ reason: "journal_confirmed" });
    await expect(proof(u.evChair, claimId, "dept", "image")).resolves.toMatchObject({
      status: "signed", pngBase64: saved.pngBase64,
    });
  });

  it("rejects prepared requests after an A→B→A assignment and blocks both modes during restore hold", async () => {
    const id = await makeClaim("10.2");
    await setMode("required", 0);
    const prepared = await prepare(u.training, id);
    const reassign = (fromAccountId: string, toAccountId: string) => adminReassignDef.handler(asAdmin(u.admin, {
      claimId: id, stage: "dept", round: 1, fromAccountId, toAccountId, reason: "시험 승인자 교체",
    }));
    await reassign(deptAccount, "literature");
    await reassign("literature", deptAccount);
    expect((await getClaim(id)).assignmentVersion).toBe(2);
    expect(await reason(approve(u.training, id, "dept", prepared.operationId))).toBe("signature_preparation_stale");
    await setMode("outage", 1);
    const outage = await unsigned(u.training, id);
    vi.stubEnv("SIGNATURE_RESTORE_HOLD", "1");
    expect(await reason(prepare(u.training, id))).toBe("signature_restore_hold");
    expect(await reason(unsigned(u.training, id))).toBe("signature_restore_hold");
    expect(await reason(approve(u.training, id, "dept", outage.operationId))).toBe("signature_restore_hold");
    await expect(getClaimApprovalModeDef.handler(as(u.training, {}))).resolves.toMatchObject({ restoreHold: true });
    await expect(rejectClaimDef.handler(as(u.training, { claimId: id, stage: "dept", round: 1, reason: "청구 정보 확인 필요" }))).resolves.toMatchObject({ status: "rejected" });
  });

  it("keeps former chair access on the exact restored version, and immediately blocks material after holder revocation", async () => {
    const id = await makeClaim("10.2");
    await setMode("required", 0);
    const signed = await deptSigned(id);
    await rejectClaimDef.handler(as(u.evChair, { claimId: id, stage: "chair", round: 1, reason: "청구 증빙 확인 필요" }));
    const ref = db.doc(`claims/${id}`);
    const old = await getClaim(id);
    await ref.update({ status: "cancelled", cancelled: { by: "claimant", fromStatus: "rejected", reason: "시험 취소", at: Timestamp.now() } });
    await db.doc(`claims/${id}/files/${old.entries[0].fileIds[0]}`).set({ originalSha256: "artificial-sha" });
    await adminRestoreCancelledClaimDef.handler(asAdmin(u.admin, { claimId: id, reason: "청구 복구 시험" }));
    await expect(proof(u.evChair, id, "dept", "image", 1, 0)).resolves.toMatchObject({ pngBase64: signed.pngBase64 });
    await expect(proof(u.evChair, id, "dept", "image", 1, 1)).resolves.toEqual({ status: "unavailable" });
    await expect(proof(u.finance, id, "dept", "contact", 1, 0)).resolves.toEqual({ status: "unavailable" });
    await holderRevocationRef(deptAccount, 1).set({ reason: "reset" });
    await expect(proof(u.evChair, id, "dept", "contact", 1, 0)).resolves.toEqual({ status: "unavailable" });
    await expect(proof(u.evChair, id, "dept", "status", 1, 0)).resolves.toMatchObject({ status: "deleted", allowed: false });
  });

  it("rechecks the current chair assignment immediately before returning private material", async () => {
    const id = await makeClaim("10.2");
    await setMode("required", 0);
    await deptSigned(id);
    const runTransaction = db.runTransaction.bind(db);
    let reads = 0;
    const run = vi.spyOn(db, "runTransaction").mockImplementation(async (fn, options) => {
      if (++reads === 2) {
        await db.doc(`claims/${id}`).update({ "assignee.accountId": "facility-chair", currentAssigneeIds: ["facility-chair"] });
      }
      return runTransaction(fn, options);
    });
    try {
      await expect(proof(u.evChair, id, "dept", "contact")).resolves.toEqual({ status: "unavailable" });
    } finally {
      run.mockRestore();
    }
  });

  it("does not treat an admin queue rejection as permission to read the department approver's proof", async () => {
    const id = await makeClaim("15.1");
    await setMode("required", 0);
    await adminReassignDef.handler(asAdmin(u.admin, { claimId: id, stage: "dept", round: 1, fromAccountId: "youth", toAccountId: "vision-chair", reason: "부장 대신 위원장 재지정" }));
    await deptSigned(id, u.visionChair);
    await db.doc(`claims/${id}`).update({ "assignee.since": Timestamp.fromMillis(Date.now() - 8 * 86_400_000) });
    await adminRejectQueuedDef.handler(asAdmin(u.admin, { claimId: id, stage: "chair", round: 1, reason: "처리할 위원장이 없습니다" }));
    await expect(proof(u.admin, id, "dept", "status")).resolves.toMatchObject({ status: "signed", allowed: false });
    for (const uid of [u.admin, u.finance, u.facChair]) await expect(proof(uid, id, "dept", "image")).resolves.toEqual({ status: "unavailable" });
    await seedActiveAccount("vision-chair", "chair", "15", { uid: "new-vision-holder" });
    await db.doc("users/vision-chair").update({ holderRound: 2 });
    await expect(proof("new-vision-holder", id, "dept", "status")).resolves.toMatchObject({ status: "deleted", allowed: false });
  });
});
