// Steps shared by submitClaim and resubmitClaim (design.md 6.5, 6.6).
import type { DocumentSnapshot, Transaction } from "firebase-admin/firestore";
import type { Committee, Department, ItemCode, ReceiptEntry } from "../shared/types";
import { db, Timestamp } from "../lib/firebase";
import { invalid } from "../lib/errors";
import { sha256Hex } from "../lib/links";
import type { ReceiptForReservation } from "../duplicates/reserve";
import { colorKeepOf } from "./form";
import { checkFileBytes, downloadPinned, pinUpload, storeCopy, storedFileName, type StoredCopy } from "./files";
import type { ClaimFormInput, FileRef, NormalizedForm } from "./form";
import { parseRunRef, type StatReceipt } from "../ocr/stats";
import type { FileFact } from "./decisions";
import type { SlotDoc } from "./types";

export const refKey = (f: FileRef) => ("slotId" in f ? `s:${f.slotId}` : `f:${f.fileId}`);
/** File ids are derived from draft + slot, so the same draft always maps a slot to the same file id (6.6). */
export const fileIdFor = (draftId: string, slotId: string) => `f_${sha256Hex(`${draftId}:${slotId}`).slice(0, 24)}`;

export interface NewFile {
  slotId: string;
  fileId: string;
  fileName: string;
  contentType: string;
  pages: number;
  originalSha256: string;
  storedSha256: string;
  copy: StoredCopy;
  uploadPath: string;
  uploadGeneration: string;
  /** 6.11 processing applied to the archived copy (null for PDFs). */
  imgprocVersion: string | null;
  imgprocMode: string | null;
}

async function mapLimit<T, R>(items: T[], n: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/**
 * For every slot referenced by the form: pin generation, read, check, and copy to this run's path.
 * Returns the processed files; `copies` lists what was written (for cleanup on rejection).
 */
export async function prepareNewFiles(args: {
  draftId: string;
  claimId: string;
  lockId: string;
  form: NormalizedForm;
  slots: Map<string, SlotDoc & { slotId: string }>;
}): Promise<{ files: Map<string, NewFile>; copies: StoredCopy[] }> {
  const work: { slotId: string; receiptNo: number; fileNo: number; colorKeep: boolean }[] = [];
  args.form.receipts.forEach((r, ri) =>
    r.files.forEach((f, fi) => {
      if ("slotId" in f) work.push({ slotId: f.slotId, receiptNo: ri + 1, fileNo: fi + 1, colorKeep: colorKeepOf(f) });
    }),
  );
  for (const w of work) {
    if (!args.slots.has(w.slotId)) invalid("slot_not_found", undefined, { slotId: w.slotId });
  }
  const copies: StoredCopy[] = [];
  const files = new Map<string, NewFile>();
  await mapLimit(work, 3, async (w) => {
    const slot = args.slots.get(w.slotId)!;
    const pin = await pinUpload(slot);
    const original = await downloadPinned(slot.path, pin);
    const checked = await checkFileBytes(original, w.slotId, { colorKeep: w.colorKeep });
    const fileId = fileIdFor(args.draftId, w.slotId);
    const fileName = storedFileName(w.receiptNo, w.fileNo, checked.contentType);
    const copy = await storeCopy({ claimId: args.claimId, fileId, lockId: args.lockId, fileName, checked });
    copies.push(copy);
    files.set(w.slotId, {
      slotId: w.slotId,
      fileId,
      fileName,
      contentType: checked.contentType,
      pages: checked.pages,
      originalSha256: checked.originalSha256,
      storedSha256: checked.storedSha256,
      copy,
      uploadPath: slot.path,
      uploadGeneration: pin.generation,
      imgprocVersion: checked.imgprocVersion,
      imgprocMode: checked.imgprocMode,
    });
  });
  return { files, copies };
}

export interface ExistingFile {
  fileId: string;
  originalSha256: string;
  generation: string;
}

export function fileFacts(form: NormalizedForm, newFiles: Map<string, NewFile>, existing: Map<string, ExistingFile>): FileFact[] {
  return form.receipts.flatMap((r) =>
    r.files.map((f) => {
      if ("slotId" in f) {
        const n = newFiles.get(f.slotId)!;
        return { ref: refKey(f), sha: n.originalSha256, generation: n.uploadGeneration };
      }
      const e = existing.get(f.fileId)!;
      return { ref: refKey(f), sha: e.originalSha256, generation: e.generation };
    }),
  );
}

const fileIdOf = (draftId: string, f: FileRef) => ("slotId" in f ? fileIdFor(draftId, f.slotId) : f.fileId);

export function reservationReceipts(
  draftId: string,
  form: NormalizedForm,
  newFiles: Map<string, NewFile>,
  existing: Map<string, ExistingFile>,
): ReceiptForReservation[] {
  return form.receipts.map((r) => ({
    receiptId: r.receiptId,
    receiptDate: r.receiptDate,
    merchantKey: r.merchantKey,
    receiptAmountCents: r.receiptAmountCents,
    files: r.files.map((f) => ({
      fileId: fileIdOf(draftId, f),
      originalSha256: "slotId" in f ? newFiles.get(f.slotId)!.originalSha256 : existing.get(f.fileId)!.originalSha256,
    })),
    exceptionReason: r.exceptionReason,
  }));
}

export interface OrgReads {
  dept: Department | undefined;
  committee: Committee | undefined;
  items: Map<string, ItemCode | undefined>;
}

/** Reads department, committee, and every item code used by the form (transaction reads). */
export async function readOrg(tx: Transaction, form: NormalizedForm): Promise<OrgReads> {
  const codes = [...new Set(form.receipts.flatMap((r) => r.allocations.map((a) => a.itemCode)))];
  const refs = [
    db.doc(`departments/${form.departmentCode}`),
    db.doc(`committees/${form.committeeCode}`),
    ...codes.map((c) => db.doc(`itemCodes/${c}`)),
  ];
  const snaps: DocumentSnapshot[] = await tx.getAll(...refs);
  return {
    dept: snaps[0].data() as Department | undefined,
    committee: snaps[1].data() as Committee | undefined,
    items: new Map(codes.map((c, i) => [c, snaps[i + 2].data() as ItemCode | undefined])),
  };
}

/** Usable organization (codes lifecycle, 6.7): active && claimable && status active (missing status = active). */
export const orgUsable = (o: Pick<Committee, "active" | "claimable" | "status"> | undefined): boolean =>
  !!o && o.active === true && o.claimable === true && (o.status ?? "active") === "active";

/** 6.6 step 6 / 6.5: department and committee usable, and each item code active + claimable + in that department. */
export function checkOrg(form: NormalizedForm, org: OrgReads, departmentOk: boolean) {
  const d = org.dept;
  const c = org.committee;
  const deptOk = departmentOk && orgUsable(d) && orgUsable(c) && d!.committeeCode === form.committeeCode;
  const badItems: { receiptId: string; itemCode: string }[] = [];
  for (const r of form.receipts) {
    for (const a of r.allocations) {
      const it = org.items.get(a.itemCode);
      if (!it || it.active !== true || it.claimable !== true || it.departmentCode !== form.departmentCode) {
        badItems.push({ receiptId: r.receiptId, itemCode: a.itemCode });
      }
    }
  }
  return { deptOk, badItems };
}

export function buildEntries(draftId: string, form: NormalizedForm, org: OrgReads): ReceiptEntry[] {
  return form.receipts.map((r) => ({
    receiptId: r.receiptId,
    receiptDate: r.receiptDate,
    merchant: r.merchant,
    noMerchant: r.noMerchant,
    merchantKey: r.merchantKey,
    receiptAmountCents: r.receiptAmountCents,
    fileIds: r.files.map((f) => fileIdOf(draftId, f)),
    allocations: r.allocations.map((a) => ({
      itemCode: a.itemCode,
      itemName: org.items.get(a.itemCode)!.name,
      description: a.description,
      amountCents: a.amountCents,
    })),
    claimedCents: r.claimedCents,
    partialReason: r.partialReason,
    duplicateException: r.exceptionReason ? { reason: r.exceptionReason } : null,
  }));
}

export function newFileDoc(f: NewFile, round: number) {
  return {
    fileId: f.fileId,
    path: f.copy.path,
    generation: f.copy.generation,
    fileName: f.fileName,
    contentType: f.contentType,
    sizeBytes: f.copy.sizeBytes,
    pages: f.pages,
    originalSha256: f.originalSha256,
    storedSha256: f.storedSha256,
    imgprocVersion: f.imgprocVersion ?? null,
    imgprocMode: f.imgprocMode ?? null,
    fingerprints: [],
    thumbnailPath: null,
    addedInRound: round,
    uploadedAt: Timestamp.now(),
  };
}

export function contactDoc(form: NormalizedForm) {
  return {
    claimantPhone: form.claimant.phone,
    claimantAddress: form.claimant.address,
    payeeAddress: form.payee?.address ?? null,
    effectiveAddress: form.effectiveAddress,
  };
}

/**
 * 6.9.7 statistics input per receipt: the card's runRef (as sent; checked by parseRunRef), its submitted NEW slots
 * with the original upload path and pinned upload generation, and the submitted values. `input` and `form` list the
 * receipts in the same order (validateForm keeps it).
 */
export function statReceipts(input: ClaimFormInput, form: NormalizedForm, newFiles: Map<string, NewFile>): StatReceipt[] {
  return form.receipts.map((r, i) => {
    const raw = input.receipts[i]?.receiptId === r.receiptId ? input.receipts[i].runRef : undefined;
    return {
      runRef: parseRunRef(raw),
      slots: r.files.flatMap((f) => {
        if (!("slotId" in f)) return [];
        const n = newFiles.get(f.slotId);
        return n ? [{ slotId: f.slotId, path: n.uploadPath, generation: n.uploadGeneration }] : [];
      }),
      submitted: { totalCents: r.receiptAmountCents, receiptDate: r.receiptDate, merchant: r.noMerchant ? null : r.merchant },
    };
  });
}
