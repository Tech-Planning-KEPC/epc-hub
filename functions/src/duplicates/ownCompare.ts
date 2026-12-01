// getDuplicateComparison (design.md 8.2 [나란히 비교], 6.10, 10.4, Q38).
// Side-by-side view of this round's receipt and the SAME claimant's earlier receipt it strongly matched.
// Checks (right before issuing, with the login link re-checked, 9.12):
//   1. the caller may view the requested round (viewableRounds) and the receipt belongs to that round;
//   2. claims/{id}/duplicateRefs/{round} has a STRONG ref for that receipt (only refs fixed to that round);
//   3. both claims have the same claimantEmailKey;
//   4. the previous claim is not cancelled and its latest round still has that receipt with the same files and
//      generations;
//   5. that latest receipt is still a strong match (date, receipt amount, normalized merchant).
// Any failure => no previous image, { available: false } ("이전 영수증을 더 이상 비교할 수 없습니다"); no fallback to
// another round or file. URLs are 5-minute signed URLs, never logged; the duplicate_compare_issued audit record is
// written BEFORE the URLs are made (audit failure => no URL).
import { z } from "zod";
import { LIMITS } from "../shared/constants";
import type { Claim, ClaimFile, ReceiptEntry } from "../shared/types";
import { db } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { requireStaff } from "../lib/session";
import { denied, notFound } from "../lib/errors";
import { writeAudit } from "../lib/audit";
import { millis, recheckStaffNow, viewableRounds } from "../claims/common";
import { signedReadUrl } from "../claims/read";
import { refs } from "./keys";
import { progressOf, strongEntryMatch, type Progress } from "./own";
import { duplicateRefsRef, type DuplicateRef, type DuplicateRefsDoc } from "./ownSubmit";

const schema = z.object({
  claimId: z.string().min(1).max(128),
  round: z.number().int().min(1).max(LIMITS.maxRounds),
  receiptId: z.string().min(1).max(40),
  /** Which strong ref of that receipt (several earlier claims may match). */
  refIndex: z.number().int().min(0).max(4).optional(),
});

export interface CompareFile {
  fileId: string;
  url: string;
  contentType: string;
  pages: number;
}

export interface CompareSide {
  receiptId: string;
  receiptDate: string;
  merchant: string | null;
  receiptAmountCents: number;
  claimedCents: number;
  files: CompareFile[];
}

export type ComparisonResult =
  | {
      available: true;
      strongRefCount: number;
      refIndex: number;
      current: CompareSide & { claimNo: string; round: number };
      previous: CompareSide & {
        claimNo: string;
        committeeName: string;
        departmentName: string;
        submittedAt: number | null;
        status: Claim["status"];
        progress: Progress;
        /** Claimed amount when the ref was recorded, only when it differs from the latest (제출 당시 → 지금). */
        claimedCentsAtRef: number | null;
      };
      expiresAt: number;
    }
  | { available: false; reason: string; strongRefCount: number };

const unavailable = (reason: string, strongRefCount = 0): ComparisonResult => ({ available: false, reason, strongRefCount });

async function filesOf(claimId: string, fileIds: string[]) {
  if (!fileIds.length) return [];
  const snaps = await db.getAll(...fileIds.map((f) => refs.file(claimId, f)));
  return snaps.map((s) => (s.data() as ClaimFile | undefined) ?? null);
}

export const getDuplicateComparisonDef = defineCallable({ schema }, async (data, req): Promise<ComparisonResult> => {
  const s = await requireStaff(req);
  const cSnap = await refs.claim(data.claimId).get();
  if (!cSnap.exists) notFound("claim_not_found");
  const claim = cSnap.data() as Claim;

  // 1. round visibility and receipt membership.
  const rounds = await viewableRounds(s, data.claimId, claim);
  const view = rounds.get(data.round);
  if (!view) denied("not_viewer");
  const entry = view.entries.find((e) => e.receiptId === data.receiptId);
  if (!entry) denied("receipt_not_in_round");

  // 2. a strong ref fixed to the requested round.
  const refsDoc = (await duplicateRefsRef(data.claimId, data.round).get()).data() as DuplicateRefsDoc | undefined;
  const strong: DuplicateRef[] = (refsDoc?.receipts?.[data.receiptId]?.refs ?? []).filter((r) => r.strength === "strong");
  if (!strong.length) return unavailable("no_strong_ref");
  const refIndex = data.refIndex ?? 0;
  const ref = strong[refIndex];
  if (!ref) return unavailable("no_strong_ref", strong.length);

  // 3. same claimant email key (the ref was recorded for this claim's key too).
  const pSnap = await refs.claim(ref.prevClaimId).get();
  const prev = pSnap.data() as Claim | undefined;
  if (!prev) return unavailable("previous_missing", strong.length);
  if (!claim.claimantEmailKey || prev.claimantEmailKey !== claim.claimantEmailKey) return unavailable("not_same_claimant", strong.length);
  if (refsDoc?.claimantEmailKey && refsDoc.claimantEmailKey !== claim.claimantEmailKey) return unavailable("not_same_claimant", strong.length);

  // 4. previous claim live, its latest round still holds the same receipt with the same files and generations.
  if (prev.status === "cancelled") return unavailable("previous_cancelled", strong.length);
  const latest: ReceiptEntry | undefined = prev.entries?.find((e) => e.receiptId === ref.prevReceiptId);
  if (!latest) return unavailable("previous_receipt_removed", strong.length);
  const sameFileSet =
    ref.prevFileIds.length > 0 &&
    ref.prevFileIds.length === (latest.fileIds ?? []).length &&
    ref.prevFileIds.every((f) => latest.fileIds.includes(f));
  if (!sameFileSet) return unavailable("previous_files_changed", strong.length);
  const prevFiles = await filesOf(ref.prevClaimId, ref.prevFileIds);
  const gensOk = prevFiles.every(
    (f, i) => !!f && !!f.path && ref.prevFileGenerations?.[i] != null && String(f.generation) === ref.prevFileGenerations[i],
  );
  if (!gensOk) return unavailable("previous_files_changed", strong.length);

  // 5. still a strong match.
  if (!strongEntryMatch(entry, latest)) return unavailable("no_longer_matching", strong.length);

  const curFiles = await filesOf(data.claimId, entry.fileIds ?? []);
  if (curFiles.some((f) => !f?.path)) return unavailable("current_file_missing", strong.length);

  // Sensitive read: re-check the login link right before issuing (9.12), then record the issuance first.
  const u = await recheckStaffNow(s);
  await writeAudit(null, {
    action: "duplicate_compare_issued",
    actor: { accountId: s.accountId, authUid: s.uid },
    target: `claims/${data.claimId}`,
    details: {
      claimId: data.claimId,
      round: data.round,
      receiptId: data.receiptId,
      prevClaimId: ref.prevClaimId,
      prevReceiptId: ref.prevReceiptId,
      holderRound: u.holderRound,
    },
  });

  const sign = async (fs: (ClaimFile | null)[]): Promise<CompareFile[]> =>
    Promise.all(
      fs.map(async (f) => ({
        fileId: f!.fileId,
        url: await signedReadUrl(f!.path, LIMITS.receiptUrlSeconds),
        contentType: f!.contentType,
        pages: f!.pages ?? 1,
      })),
    );
  const [currentFiles, previousFiles] = await Promise.all([sign(curFiles), sign(prevFiles)]);

  return {
    available: true,
    strongRefCount: strong.length,
    refIndex,
    current: {
      claimNo: claim.claimNo,
      round: data.round,
      receiptId: entry.receiptId,
      receiptDate: entry.receiptDate,
      merchant: entry.merchant,
      receiptAmountCents: entry.receiptAmountCents,
      claimedCents: entry.claimedCents,
      files: currentFiles,
    },
    previous: {
      claimNo: prev.claimNo,
      committeeName: prev.committeeName,
      departmentName: prev.departmentName,
      submittedAt: millis(prev.firstSubmittedAt ?? prev.submittedAt),
      status: prev.status,
      progress: progressOf(prev.status),
      receiptId: latest.receiptId,
      receiptDate: latest.receiptDate,
      merchant: latest.merchant,
      receiptAmountCents: latest.receiptAmountCents,
      claimedCents: latest.claimedCents,
      claimedCentsAtRef: ref.prevClaimedCents !== latest.claimedCents ? ref.prevClaimedCents : null,
      files: previousFiles,
    },
    expiresAt: Date.now() + LIMITS.receiptUrlSeconds * 1000,
  };
});
