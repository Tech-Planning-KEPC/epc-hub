// submitClaim (design.md 6.5 fully, 6.7 "제출" row, 6.8 제출할 때).
import type { Transaction } from "firebase-admin/firestore";
import { z } from "zod";
import { logger } from "firebase-functions/v2";
import type { Claim } from "../shared/types";
import { pacificDate, pacificYear } from "../shared/time";
import { bucket, db, FieldValue, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { clientIp, requireAnonymous } from "../lib/session";
import { fail, precondition } from "../lib/errors";
import { enqueueMail } from "../lib/mailEvents";
import { prepareLimits } from "../lib/rateLimit";
import { isDevProject } from "../lib/env";
import { sha256Hex } from "../lib/links";
import { isClaimantBlocked } from "../payments/eligibility";
import { prepareReservations, type ReservationConflict } from "../duplicates/reserve";
import { ownDupCheckField, prepareOwnDuplicates } from "../duplicates/ownSubmit";
import { queueScanJobInTx } from "../jobs/scanJobs";
import { prepareDeptAssignment } from "../claims/routing";
import { deviceVerificationLost, draftIdSchema, draftRef, loadDraft, loadDraftInTx, recheckDeviceVerification, requireVerified } from "./drafts";
import { claimFormSchema, validateForm, type NormalizedForm } from "./form";
import { acquireLock, assertLockOwned, releaseLock, releaseLockInTx } from "./lock";
import { deleteCopies } from "./files";
import {
  buildEntries,
  checkOrg,
  contactDoc,
  fileFacts,
  newFileDoc,
  prepareNewFiles,
  readOrg,
  reservationReceipts,
  statReceipts,
  type NewFile,
} from "./pipeline";
import { commitWithRecovery, optionalParts, type CommitMode, type CommitOutcome } from "./recovery";
import { prepareOcrStats, type StatReceipt } from "../ocr/stats";
import { bindTxn } from "./txnBind";
import { decisionRef, isExempt, overLimit, readRejectLimits, readSubmitQuota, submissionSignatures, writeRejection } from "./decisions";

export const SUBMIT_OPTIONS = { memory: "1GiB" as const, timeoutSeconds: 300 };

export type SubmitResult =
  | { ok: true; claimId: string; claimNo: string; round: number }
  | { ok: false; reason: "duplicate"; conflicts: ReservationConflict[] }
  | { ok: false; reason: "duplicate_limit" };

type TxOutcome = CommitOutcome;

/** Claim number from counters/claims-{year} (Pacific year), e.g. 2026-0042. Read part. */
export async function readCounter(tx: Transaction) {
  const year = pacificYear(new Date());
  const ref = db.doc(`counters/claims-${year}`);
  const next = Number((await tx.get(ref)).data()?.next ?? 1);
  return {
    claimNo: `${year}-${String(next).padStart(4, "0")}`,
    commit: () => tx.set(ref, { next: next + 1, year }, { merge: true }),
  };
}

/** Converts a TxOutcome into the callable result (throws for errors; lock was already released in the tx). */
export function finishOutcome(out: TxOutcome): SubmitResult {
  if (out.kind === "accepted") return { ok: true, claimId: out.claimId, claimNo: out.claimNo, round: out.round };
  if (out.kind === "duplicate") return { ok: false, reason: "duplicate", conflicts: out.conflicts };
  if (out.kind === "limit") return { ok: false, reason: "duplicate_limit" };
  return precondition(out.reason, undefined, out.details);
}

export async function deleteUploads(files: Map<string, NewFile>) {
  await Promise.all(
    [...files.values()].map((f) =>
      bucket()
        .file(f.uploadPath)
        .delete({ ifGenerationMatch: f.uploadGeneration as any })
        .catch(() => undefined),
    ),
  );
}

const submitSchema = z.union([
  z.object({ mode: z.literal("warm"), draftId: draftIdSchema }).strict(),
  z.object({ draftId: draftIdSchema, form: claimFormSchema, expectedDraftVersion: z.number().int().nonnegative().optional() }),
]);

async function warmSubmit(draftId: string, req: Parameters<typeof requireAnonymous>[0]): Promise<{ warm: boolean }> {
  if (process.env.SUBMIT_WARM_ENABLED !== "true") return { warm: false };
  try {
    const { uid } = requireAnonymous(req);
    const { draft } = await loadDraft(req, draftId, ["new"]);
    if (draft.status !== "open" || (draft.lock?.expiresAt.toMillis() ?? 0) > Date.now()) return { warm: false };
    requireVerified(draft);
    if (await deviceVerificationLost(draft)) return { warm: false };
    const now = Date.now();
    const day = pacificDate(new Date(now));
    const draftLimit = db.doc("rateLimits/" + sha256Hex("submitWarm:draft:" + draftId).slice(0, 40));
    return await db.runTransaction(async (tx) => {
      const [prior, result] = await Promise.all([
        tx.get(draftLimit),
        prepareLimits(tx, [
          { key: "submitWarm:uid:" + uid, max: 6, windowSeconds: 3600 },
          { key: "submitWarm:all:" + day, max: 100, windowSeconds: 172800, dateScoped: true },
        ], now),
      ]);
      if (result.over || (prior.get("expiresAt")?.toMillis?.() ?? 0) > now) return { warm: false };
      result.commit();
      tx.set(draftLimit, { expiresAt: Timestamp.fromMillis(now + 5 * 60_000) });
      return { warm: true };
    });
  } catch {
    return { warm: false };
  }
}

export const submitClaimDef = defineCallable(
  { schema: submitSchema, options: SUBMIT_OPTIONS },
  async (data, req): Promise<SubmitResult | { warm: boolean }> => {
    const started = performance.now();
    if ("mode" in data) {
      const outcome = await warmSubmit(data.draftId, req);
      if (isDevProject()) logger.info("claim_submit_timing", { mode: "warm", totalMs: Math.round(performance.now() - started), warm: outcome.warm });
      return outcome;
    }
    const { draftId, form: input, expectedDraftVersion } = data;
    const { uid } = requireAnonymous(req);
    const ip = clientIp(req);
    const pre = (await loadDraft(req, draftId, ["new"])).draft;
    // 같은 초안으로 다시 부르면 이미 만든 청구를 돌려준다.
    if (pre.status === "submitted") return existingResult(pre.claimId);
    requireVerified(pre);
    // 10.3 확인 근거 재검사: a remembered-device verification must still be backed by an active record.
    await recheckDeviceVerification(pre);
    const form = validateForm(input);

    const lock = await acquireLock(uid, draftId, ["new"], expectedDraftVersion);
    if ("submitted" in lock) return existingResult(lock.submitted.claimId);
    const claimId = lock.draft.claimId;
    const locked = performance.now();

    let out: TxOutcome;
    let newFiles = new Map<string, NewFile>();
    let copies: Awaited<ReturnType<typeof prepareNewFiles>>["copies"] = [];
    let prepared = locked;
    let committed = locked;
    try {
      ({ files: newFiles, copies } = await prepareNewFiles({ draftId, claimId, lockId: lock.lockId, form, slots: lock.slots }));
      const facts = fileFacts(form, newFiles, new Map());
      const sigs = submissionSignatures(draftId, lock.version, form, facts);
      // 6.9.7: per-receipt runRef (never part of the submission key: `sigs` is computed from `form` only).
      const stats = statReceipts(input, form, newFiles);
      prepared = performance.now();
      // 6.9.7 복구 순서: a technical error in the commit is recovered from this key's decision record first.
      out = await commitWithRecovery(
        { uid, draftId, kinds: ["new"], key: sigs.key, lockId: lock.lockId, version: lock.version },
        (tx, mode) => submitTx(tx, { uid, ip, draftId, claimId, lockId: lock.lockId, version: lock.version, form, newFiles, sigs, stats, mode }),
      );
      committed = performance.now();
    } catch (e) {
      // Copies are left for the cleanup job: if the commit actually happened, they are the committed files.
      await releaseLock(draftId, lock.lockId);
      if (isDevProject()) logger.info("claim_submit_timing", { mode: "submit", result: "error", totalMs: Math.round(performance.now() - started) });
      throw e;
    }

    if (out.kind === "accepted") {
      await deleteUploads(newFiles);
    } else {
      await deleteCopies(copies);
    }
    if (isDevProject()) logger.info("claim_submit_timing", {
      mode: "submit", result: out.kind, files: newFiles.size,
      pdfFiles: Array.from(newFiles.values()).filter((file) => file.contentType === "application/pdf").length,
      verifyAndLockMs: Math.round(locked - started), filesMs: Math.round(prepared - locked), commitMs: Math.round(committed - prepared),
      totalMs: Math.round(performance.now() - started),
    });
    return finishOutcome(out);
  },
);

async function existingResult(claimId: string): Promise<SubmitResult> {
  const c = (await db.doc(`claims/${claimId}`).get()).data() as Claim | undefined;
  if (!c) fail("internal", "claim_missing");
  return { ok: true, claimId, claimNo: c.claimNo, round: c.round };
}

async function submitTx(
  tx: Transaction,
  a: {
    uid: string;
    ip: string;
    draftId: string;
    claimId: string;
    lockId: string;
    version: number;
    form: NormalizedForm;
    newFiles: Map<string, NewFile>;
    sigs: { key: string; restSig: string };
    /** 6.9.7 statistics input per receipt (optional part). */
    stats: StatReceipt[];
    /** "required" = recovery re-commit (6.9.7): the optional parts (statistics 6.9.7, own-claim comparison 6.10) are left out. */
    mode: CommitMode;
  },
): Promise<TxOutcome> {
  const { form, draftId, claimId } = a;
  const dRef = draftRef(draftId);

  // ---- READS ----
  const d = await loadDraftInTx(tx, a.uid, draftId, ["new"]);
  if (d.status === "submitted") {
    const c = (await tx.get(db.doc(`claims/${d.claimId}`))).data() as Claim;
    return { kind: "accepted", claimId: d.claimId, claimNo: c.claimNo, round: c.round };
  }
  assertLockOwned(d, a.lockId, a.version);
  const { email, emailKey } = requireVerified(d);
  if (await deviceVerificationLost(d, tx)) {
    releaseLockInTx(tx, draftId);
    return { kind: "error", reason: "device_verification_lost" };
  }
  const today = pacificDate(new Date());
  const decision = (await tx.get(decisionRef(a.sigs.key))).data();
  const org = await readOrg(tx, form);
  const counter = await readCounter(tx);
  const limits = await readRejectLimits(tx, d, emailKey, a.ip, today);
  const quota = await readSubmitQuota(tx, a.uid, a.ip, today);
  const blocked = await isClaimantBlocked(emailKey, today, tx);
  const receipts = reservationReceipts(draftId, form, a.newFiles, new Map());
  // 1.17 ② 보조 판정: mode re-read and each card's evidence bound BEFORE the reservation decision.
  const txn = await bindTxn(tx, { kind: "submit", draftId, claimId, form, stats: a.stats });
  const reservations = await prepareReservations(tx, { claimId, round: 1, receipts, mode: "submit", claimantEmailKey: emailKey, txn });
  // 6.10: own-claim comparison (optional part). Only when the submission can be accepted; a technical failure
  // throws OwnDupFailure and the recovery commits again without it.
  const parts = optionalParts(a.mode);
  const own = parts.ownDuplicates && reservations.ok ? await prepareOwnDuplicates(tx, { claimId, round: 1, emailKey, receipts }) : null;
  // 6.9.7: auto-read statistics (optional part, never blocks the submit). Read only when the claim can be accepted.
  const ocrStats = parts.ocrStats && reservations.ok ? await prepareOcrStats(tx, { draftId, receipts: a.stats }) : null;
  const routing = await prepareDeptAssignment(tx, { committeeCode: form.committeeCode, departmentCode: form.departmentCode });

  // ---- DECIDE ----
  // The same submission key returns the stored decision and is not charged again.
  if (decision?.result === "rejected") {
    releaseLockInTx(tx, draftId);
    return { kind: "duplicate", conflicts: decision.conflicts as ReservationConflict[] };
  }
  if (blocked.blocked) {
    releaseLockInTx(tx, draftId);
    return { kind: "error", reason: "claimant_blocked" };
  }
  const { deptOk, badItems } = checkOrg(form, org, routing.departmentOk);
  if (!deptOk) {
    releaseLockInTx(tx, draftId);
    return { kind: "error", reason: "department_closed" };
  }
  if (badItems.length) {
    releaseLockInTx(tx, draftId);
    return { kind: "error", reason: "item_unavailable", details: { items: badItems } };
  }
  if (!reservations.ok) {
    const charged = !isExempt(d, form, a.sigs.restSig, reservations.conflicts);
    if (charged && overLimit(limits)) {
      releaseLockInTx(tx, draftId);
      return { kind: "limit" };
    }
    writeRejection(tx, { draftRef: dRef, draft: d, draftId, key: a.sigs.key, restSig: a.sigs.restSig, form, conflicts: reservations.conflicts, charged, limits });
    return { kind: "duplicate", conflicts: reservations.conflicts };
  }

  if (quota.over) {
    releaseLockInTx(tx, draftId);
    return { kind: "error", reason: "submit_rate_limited" };
  }

  // ---- WRITES ----
  const now = Timestamp.now();
  quota.commit();
  const claimNo = counter.claimNo;
  counter.commit();
  reservations.commit(tx);
  own?.commit(tx);
  ocrStats?.commit(tx, { claimId, round: 1, now });
  const entries = buildEntries(draftId, form, org);
  const routed = routing.commit(tx, {
    claimId,
    claimNo,
    round: 1,
    isResubmit: false,
    committeeName: org.committee!.name,
    departmentName: org.dept!.name,
    totalCents: form.totalCents,
    claimantName: form.claimant.nameKo,
  });
  const usedItemCodes = [...new Set(entries.flatMap((e) => e.allocations.map((x) => x.itemCode)))];
  const claim: Omit<Claim, "submittedAt" | "updatedAt" | "duplicateScan" | "firstSubmittedAt" | "closedAt" | "lastRestore"> = {
    claimNo,
    draftId,
    status: "dept_review",
    round: 1,
    committeeCode: form.committeeCode,
    committeeName: org.committee!.name,
    departmentCode: form.departmentCode,
    departmentName: org.dept!.name,
    entries,
    totalCents: form.totalCents,
    duplicateWarnings: [...reservations.warnings, ...(own?.warnings ?? [])],
    ownDupCheck: ownDupCheckField(1, own ? own.status : "unchecked"),
    restoreNo: 0,
    claimant: { nameKo: form.claimant.nameKo, nameEn: form.claimant.nameEn, email, delivery: form.claimant.delivery },
    payee: form.payee ? { nameEn: form.payee.nameEn } : null,
    effectivePayee: form.effectivePayee,
    claimantEmailKey: emailKey,
    usedItemCodes,
    assignee: routed.assignee,
    assignmentVersion: 1,
    currentAssigneeIds: routed.currentAssigneeIds,
    viewerIds: routed.viewerIds,
    approvals: { dept: null, chair: null, finance: null },
    rejection: null,
    cancelled: null,
    paymentId: null,
    linkVersion: 1,
    submitterUid: a.uid,
    revisionDraftId: null,
  };
  const claimRef = db.doc(`claims/${claimId}`);
  tx.create(claimRef, {
    ...claim,
    duplicateScan: { round: 1, status: "pending", at: now },
    firstSubmittedAt: now,
    submittedAt: now,
    updatedAt: now,
  });
  // 6.8: the duplicate-scan job is created in the same commit (jobs/scanJobs sweeps any that are missing).
  queueScanJobInTx(tx, claimId, 1, now);
  tx.create(db.doc(`claims/${claimId}/private/contact`), contactDoc(form));
  for (const f of a.newFiles.values()) tx.create(db.doc(`claims/${claimId}/files/${f.fileId}`), newFileDoc(f, 1));
  tx.create(claimRef.collection("events").doc(), {
    type: "submitted",
    round: 1,
    stage: "dept",
    actor: "claimant",
    reason: null,
    fromStatus: null,
    toStatus: "dept_review",
    at: now,
  });
  // usedCount: every code is a first use in a new claim.
  for (const code of usedItemCodes) tx.update(db.doc(`itemCodes/${code}`), { usedCount: FieldValue.increment(1) });
  enqueueMail(tx, {
    type: "claim_received",
    claimId,
    to: [{ kind: "claimant", email }],
    data: { claimNo, totalCents: form.totalCents, departmentName: org.dept!.name },
  });
  tx.update(dRef, { status: "submitted", submittedAt: now, lock: null });
  tx.set(decisionRef(a.sigs.key), {
    draftId,
    result: "accepted",
    claimId,
    round: 1,
    conflicts: [],
    charged: false,
    at: now,
    expiresAt: Timestamp.fromMillis(now.toMillis() + 3 * 86400_000),
  });
  return { kind: "accepted", claimId, claimNo, round: 1 };
}
