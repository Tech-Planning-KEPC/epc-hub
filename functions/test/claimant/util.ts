// Shared helpers for claimant tests. Import AFTER the vi.mock() calls in each test file.
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { anonToken, fakeRequest } from "../helpers";
import { bucket, db } from "../../src/lib/firebase";
import { handlers } from "../../src/claimant/handlers";
import type { ClaimFormInput } from "../../src/claimant/form";

export const H = handlers;

export const req = <T>(data: T, uid = "anon-1", ip = "203.0.113.7") => fakeRequest(data, anonToken(uid), ip);

export async function seedOrg() {
  const batch = db.batch();
  batch.set(db.doc("committees/10"), { code: "10", name: "전도위원회", slug: "evangelism", sortOrder: 10, claimable: true, active: true, chairId: "evangelism-chair" });
  batch.set(db.doc("departments/10.1"), { code: "10.1", committeeCode: "10", name: "새생명전도부", slug: "new-life-evangelism", sortOrder: 1, claimable: true, active: true, leaderId: "new-life-evangelism", redirectVersion: 0, redirect: null });
  batch.set(db.doc("departments/10.2"), { code: "10.2", committeeCode: "10", name: "훈련지원부", slug: "training-support", sortOrder: 2, claimable: true, active: true, leaderId: "training-support", redirectVersion: 0, redirect: null });
  batch.set(db.doc("departments/10.9"), { code: "10.9", committeeCode: "10", name: "닫힌부", slug: "closed-dept", sortOrder: 9, claimable: true, active: false, leaderId: "closed-dept", redirectVersion: 0, redirect: null });
  const item = (code: string, departmentCode: string, name: string, active = true) =>
    batch.set(db.doc(`itemCodes/${code}`), { code, departmentCode, committeeCode: "10", name, claimable: true, active, usedCount: 0 });
  item("10.102", "10.1", "VIP 집회");
  item("10.103", "10.1", "전도지");
  item("10.104", "10.1", "사용 중지 항목", false);
  item("10.201", "10.2", "훈련 교재");
  await batch.commit();
}

export async function jpeg(seed: number, w = 120, h = 90) {
  return sharp({ create: { width: w, height: h, channels: 3, background: { r: seed % 256, g: (seed * 7) % 256, b: (seed * 13) % 256 } } })
    .jpeg()
    .toBuffer();
}

export async function pdf(pages: number) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([200, 200]);
  return Buffer.from(await doc.save());
}

export async function latestCode(email: string): Promise<string> {
  const snap = await db.collection("mailEvents").where("type", "==", "claimant_email_code").get();
  const mine = snap.docs.map((d) => d.data()).filter((d) => d.to[0].email === email);
  mine.sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0));
  if (!mine.length) throw new Error("no code mail");
  return mine[0].data.code as string;
}

/** A code-verified "new" draft. Outside public-device mode the server remembers the device (10.3, Q53). */
export async function verifiedDraft(uid: string, email: string, opts: { publicDevice?: boolean } = {}) {
  const { draftId } = await H.createDraft(req({}, uid));
  await H.sendClaimantEmailCode(req({ draftId, email }, uid));
  const code = await latestCode(email);
  const r = await H.verifyClaimantEmail(req({ draftId, code, ...(opts.publicDevice ? { publicDevice: true } : {}) }, uid));
  return { draftId, deviceSecret: r.deviceSecret };
}

export async function upload(uid: string, draftId: string, buf: Buffer, contentType: "image/jpeg" | "application/pdf" | "image/png" = "image/jpeg") {
  const s = await H.createUploadSlot(req({ draftId, sizeBytes: buf.length, contentType }, uid));
  await bucket().file(s.path).save(buf, { resumable: false, contentType });
  return s.slotId;
}

export function form(receipts: ClaimFormInput["receipts"], over: Partial<ClaimFormInput> = {}): ClaimFormInput {
  return {
    committeeCode: "10",
    departmentCode: "10.1",
    receipts,
    claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", phone: "408-555-1234", delivery: "pickup", address: null },
    payee: null,
    ...over,
  };
}

export function receipt(receiptId: string, files: { slotId: string }[] | { fileId: string }[] | ({ slotId: string } | { fileId: string })[], over: Partial<ClaimFormInput["receipts"][number]> = {}) {
  return {
    receiptId,
    receiptDate: "2026-11-15",
    merchant: "Costco",
    noMerchant: false,
    receiptAmount: "120.00",
    files,
    allocations: [{ itemCode: "10.102", description: "VIP 집회 다과", amount: "120.00" }],
    partialReason: null,
    exceptionReason: null,
    ...over,
  };
}

/** Submit a simple one-receipt claim for `email`; returns ids. */
export async function submitSimple(uid: string, email: string, seed = 1, over: Partial<ClaimFormInput["receipts"][number]> = {}) {
  const { draftId } = await verifiedDraft(uid, email);
  const slotId = await upload(uid, draftId, await jpeg(seed));
  const res = await H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId }], over)]) }, uid));
  return { draftId, slotId, res };
}

export async function errReason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e: any) {
    return e?.details?.reason ?? e?.message;
  }
  return "no_error";
}
