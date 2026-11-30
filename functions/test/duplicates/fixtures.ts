// Fixtures for duplicates tests: claims with entries/files, reservation helper, storage uploads.
import sharp from "sharp";
import { db, Timestamp, bucket } from "../../src/lib/firebase";
import { normalizeMerchant } from "../../src/shared/merchant";
import { sha256Hex } from "../../src/lib/links";
import { prepareReservations, prepareRelease, type ReceiptForReservation } from "../../src/duplicates/reserve";
import type { Claim, ReceiptEntry } from "../../src/shared/types";

export interface R {
  receiptId: string;
  date: string;
  amount: number;
  merchant: string | null;
  files: { fileId: string; sha?: string; contentType?: string; path?: string; generation?: string }[];
  exception?: string | null;
}

export const toReservation = (r: R): ReceiptForReservation => ({
  receiptId: r.receiptId,
  receiptDate: r.date,
  merchantKey: r.merchant === null ? null : normalizeMerchant(r.merchant),
  receiptAmountCents: r.amount,
  files: r.files.map((f) => ({ fileId: f.fileId, originalSha256: f.sha ?? sha256Hex(f.fileId) })),
  exceptionReason: r.exception ?? null,
});

export const entryOf = (r: R): ReceiptEntry => ({
  receiptId: r.receiptId,
  receiptDate: r.date,
  merchant: r.merchant,
  noMerchant: r.merchant === null,
  merchantKey: r.merchant === null ? null : normalizeMerchant(r.merchant),
  receiptAmountCents: r.amount,
  fileIds: r.files.map((f) => f.fileId),
  allocations: [{ itemCode: "10.102", itemName: "x", description: "x", amountCents: r.amount }],
  claimedCents: r.amount,
  partialReason: null,
  duplicateException: r.exception ? { reason: r.exception } : null,
});

/** Write claim doc + files docs (no reservations). */
export async function seedClaim(
  claimId: string,
  receipts: R[],
  opts: { round?: number; status?: Claim["status"]; scan?: Claim["duplicateScan"] | "none" } = {},
) {
  const round = opts.round ?? 1;
  const scan = opts.scan === "none" ? null : (opts.scan ?? { round, status: "done", at: Timestamp.now() });
  await db.doc(`claims/${claimId}`).set({
    claimNo: `2026-${claimId}`,
    draftId: `d_${claimId}`,
    status: opts.status ?? "finance_review",
    round,
    committeeCode: "10",
    committeeName: "전도위원회",
    departmentCode: "10.1",
    departmentName: "새생명전도부",
    entries: receipts.map(entryOf),
    totalCents: receipts.reduce((a, r) => a + r.amount, 0),
    duplicateWarnings: [],
    restoreNo: 0,
    duplicateScan: scan,
    claimant: { nameKo: "홍길동", nameEn: "HONG", email: "h@example.com", delivery: "pickup" },
    payee: null,
    effectivePayee: { nameEn: "HONG", delivery: "pickup" },
    claimantEmailKey: "h@example.com",
    usedItemCodes: [],
    assignee: null,
    currentAssigneeIds: [],
    viewerIds: [],
    approvals: { dept: null, chair: null, finance: null },
    rejection: null,
    cancelled: null,
    paymentId: null,
    linkVersion: 1,
    submitterUid: "anon",
    submittedAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  for (const r of receipts) {
    for (const f of r.files) {
      await db.doc(`claims/${claimId}/files/${f.fileId}`).set(
        {
          fileId: f.fileId,
          path: f.path ?? `claims/${claimId}/files/${f.fileId}/lock`,
          generation: f.generation ?? "1",
          fileName: `${f.fileId}.jpg`,
          contentType: f.contentType ?? "image/jpeg",
          sizeBytes: 100,
          pages: 1,
          originalSha256: f.sha ?? sha256Hex(f.fileId),
          storedSha256: "x",
          fingerprints: [],
          thumbnailPath: null,
          addedInRound: round,
          uploadedAt: Timestamp.now(),
        },
        { merge: true },
      );
    }
  }
}

/** Run prepareReservations (+ commit when ok) in one transaction. */
export async function reserve(claimId: string, receipts: R[], mode: "submit" | "resubmit" | "restore" = "submit", round = 1) {
  return db.runTransaction(async (tx) => {
    const prep = await prepareReservations(tx, { claimId, round, receipts: receipts.map(toReservation), mode });
    if (prep.ok) prep.commit(tx);
    return { ok: prep.ok, conflicts: prep.conflicts, warnings: prep.warnings };
  });
}

/** Seed claim docs then reserve (typical submit). */
export async function submit(claimId: string, receipts: R[], opts: Parameters<typeof seedClaim>[2] = {}) {
  const res = await reserve(claimId, receipts, "submit", opts.round ?? 1);
  if (res.ok) await seedClaim(claimId, receipts, opts);
  return res;
}

export async function release(claimId: string) {
  await db.runTransaction(async (tx) => {
    const p = await prepareRelease(tx, { claimId });
    p.commit(tx);
  });
  await db.doc(`claims/${claimId}`).set({ status: "cancelled" }, { merge: true });
}

export const summary = async (key: string) => (await db.doc(`receiptMetaKeys/${key}`).get()).data() as any;

/** Synthetic receipt-like image: deterministic pattern from a seed. */
export async function makeImage(seed: number, opts: { width?: number; height?: number; quality?: number } = {}) {
  const w = 64, h = 64;
  const raw = Buffer.alloc(w * h * 3);
  let x = seed * 9301 + 49297;
  const cells: number[] = [];
  for (let i = 0; i < 64; i++) {
    x = (x * 9301 + 49297) % 233280;
    cells.push(Math.floor((x / 233280) * 255));
  }
  for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) {
    const v = cells[Math.floor(py / 8) * 8 + Math.floor(px / 8)];
    raw.set([v, v, v], (py * w + px) * 3);
  }
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } })
    .resize(opts.width ?? 400, opts.height ?? 600, { kernel: "cubic" })
    .jpeg({ quality: opts.quality ?? 85 })
    .toBuffer();
}

/** Upload bytes and return { path, generation }. */
export async function upload(path: string, buf: Buffer, contentType = "image/jpeg") {
  // The storage emulator occasionally answers "Internal error" under load; retry a few times.
  for (let attempt = 1; ; attempt++) {
    try {
      const f = bucket().file(path);
      await f.save(buf, { contentType, resumable: false });
      const [meta] = await f.getMetadata();
      return { path, generation: String(meta.generation) };
    } catch (e) {
      if (attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
  }
}
