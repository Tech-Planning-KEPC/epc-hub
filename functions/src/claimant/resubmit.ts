// resubmitClaim (design.md 6.6 다시 제출 처리, 6.7 "다시 제출" row, 5.6.2 rounds).
// Not subject to the deposit block (Q26). Max 10 rounds (Q27).
import type { Transaction } from "firebase-admin/firestore";
import { z } from "zod";
import type { Claim, ClaimContact, ClaimEvent, ClaimFile, ClaimRound } from "../shared/types";
import { canRevise } from "../shared/claimRules";
import { pacificDate } from "../shared/time";
import { STAGES, type Stage } from "../shared/constants";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { clientIp, requireAnonymous } from "../lib/session";
import { fail, invalid, precondition } from "../lib/errors";
import { prepareReservations, type ReservationConflict } from "../duplicates/reserve";
import { ownDupCheckField, prepareOwnDuplicates } from "../duplicates/ownSubmit";
import { queueScanJobInTx } from "../jobs/scanJobs";
import { prepareDeptAssignment } from "../claims/routing";
import { nextAssignmentVersion } from "../claims/common";
import { signToken, verifyToken } from "../lib/links";
import { notifyPreviousApprover } from "./changeNotice";
import { draftIdSchema, draftRef, loadDraft, loadDraftInTx, requireVerified } from "./drafts";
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
  type ExistingFile,
  type NewFile,
} from "./pipeline";
import { commitWithRecovery, optionalParts, type CommitMode, type CommitOutcome } from "./recovery";
import { prepareOcrStats, type StatReceipt } from "../ocr/stats";
import { bindTxn } from "./txnBind";
import { decisionRef, isExempt, overLimit, readRejectLimits, readSubmitQuota, submissionSignatures, writeRejection } from "./decisions";
import { assertRevisionCurrent } from "./revisionState";
import { deleteUploads, finishOutcome, SUBMIT_OPTIONS, type SubmitResult } from "./submit";
import type { DraftDoc } from "./types";

type TxOutcome = CommitOutcome;

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** 10.3: changing the check payee or any address needs a fresh code even on a remembered device. */
export function changesPayeeOrAddress(form: NormalizedForm, claim: Claim, contact: ClaimContact | undefined): boolean {
  return (
    form.effectivePayee.nameEn !== claim.effectivePayee.nameEn ||
    form.effectivePayee.delivery !== claim.effectivePayee.delivery ||
    !sameJson(form.effectiveAddress, contact?.effectiveAddress) ||
    !sameJson(form.claimant.address, contact?.claimantAddress) ||
    !sameJson(form.payee?.address, contact?.payeeAddress)
  );
}

function existingRefs(form: NormalizedForm): string[] {
  return [...new Set(form.receipts.flatMap((r) => r.files.flatMap((f) => ("fileId" in f ? [f.fileId] : []))))];
}

/** Snapshot of the round being closed (5.6.2). */
export function roundSnapshot(c: Claim, movement: ClaimEvent[]): ClaimRound {
  type Assignment = ClaimRound["assignments"][number];
  const stored = (c as Claim & { roundAssignments?: Assignment[] }).roundAssignments;
  const assignments = [...(stored ?? [])];
  const include = (assignment: Assignment) => {
    if (!assignments.some((a) => a.stage === assignment.stage && a.accountId === assignment.accountId && a.via === assignment.via)) {
      assignments.push(assignment);
    }
  };
  for (const event of movement.sort((a, b) => a.at.toMillis() - b.at.toMillis())) {
    if (!event.stage || !event.details || (event.type !== "redirected" && event.type !== "reassigned")) continue;
    const { from, to, kind, fromAdminQueue } = event.details;
    const stage = event.stage;
    if ((typeof from === "string" || fromAdminQueue === true) && !assignments.some((a) => a.stage === stage && a.accountId === from)) {
      include({ stage, accountId: typeof from === "string" ? from : null, via: kind === "returned" ? "redirect" : "normal",
        since: stage === "chair" ? c.approvals.dept?.at ?? event.at : c.submittedAt });
    }
    if (typeof to === "string") {
      include({ stage, accountId: to, via: event.type === "reassigned" ? "reassign" : kind === "returned" ? "normal" : "redirect", since: event.at });
    }
  }
  for (const stage of STAGES as readonly Stage[]) {
    const approval = c.approvals[stage];
    if (approval) include({ stage, accountId: stage === "finance" ? null : approval.accountId, via: approval.via ?? "normal", since: approval.at });
  }
  const rejection = c.rejection;
  if (rejection) {
    const accountId = rejection.stage === "finance" ? null : rejection.accountId;
    if (!assignments.some((a) => a.stage === rejection.stage && a.accountId === accountId)) {
      include({ stage: rejection.stage, accountId, via: "normal", since: rejection.at });
    }
  }
  if (c.assignee) {
    const { stage, accountId, via, since } = c.assignee;
    include({ stage, accountId, via, since });
  }
  return {
    round: c.round,
    restoreNo: c.restoreNo ?? 0,
    submittedAt: c.submittedAt,
    committeeCode: c.committeeCode,
    departmentCode: c.departmentCode,
    entries: c.entries,
    totalCents: c.totalCents,
    effectivePayee: c.effectivePayee,
    assignments,
    viewerIds: c.viewerIds,
    approvals: c.approvals,
    rejection: c.rejection,
  };
}

function requireChangeConfirmation(draftId: string, d: DraftDoc, claim: Claim, confirmation?: string) {
  const startingStatus = d.baseStatus ?? "rejected";
  if (startingStatus === claim.status) return;
  const rejection = claim.status === "rejected" ? claim.rejection : null;
  const approval = startingStatus === "dept_review" && claim.status === "chair_review" ? claim.approvals.dept : null;
  const event = rejection?.at ?? approval?.at;
  if (!event) return;
  const source = JSON.stringify([draftId, claim.round, claim.linkVersion, claim.status, event.toMillis()]);
  if (confirmation && verifyToken(confirmation, "revision_confirmation")?.source === source) return;
  precondition(rejection ? "claim_rejected_meanwhile" : "claim_approved_meanwhile", undefined, {
    confirmation: signToken({ p: "revision_confirmation", source, exp: Math.floor(Date.now() / 1000) + 600 }),
    ...(rejection ? { reasonText: rejection.reason } : {}),
  });
}

export const resubmitClaimDef = defineCallable(
  { schema: z.object({ draftId: draftIdSchema, form: claimFormSchema, expectedDraftVersion: z.number().int().nonnegative().optional(), confirmation: z.string().max(4096).optional() }), options: SUBMIT_OPTIONS },
  async ({ draftId, form: input, confirmation, expectedDraftVersion }, req): Promise<SubmitResult> => {
    const { uid } = requireAnonymous(req);
    const ip = clientIp(req);
    const pre = (await loadDraft(req, draftId, ["revision"])).draft;
    // 같은 수정 초안으로 이미 처리된 적이 있으면 그 결과를 먼저 돌려준다.
    if (pre.status === "submitted") return existingResult(pre);
    requireVerified(pre);
    const form = validateForm(input);
    const kept = new Set(pre.keptFiles.map((f) => f.fileId));
    if (existingRefs(form).some((id) => !kept.has(id))) invalid("file_not_kept");

    const [claimSnap, contactSnap] = await Promise.all([
      db.doc(`claims/${pre.claimId}`).get(),
      db.doc(`claims/${pre.claimId}/private/contact`).get(),
    ]);
    const claim0 = claimSnap.data() as Claim | undefined;
    assertRevisionCurrent(claim0, pre, draftId);
    if (!canRevise(claim0.round)) precondition("revision_limit_reached");
    requireChangeConfirmation(draftId, pre, claim0, confirmation);
    if (pre.emailVerifiedBy !== "code" && changesPayeeOrAddress(form, claim0, contactSnap.data() as ClaimContact | undefined)) {
      precondition("reverify_required");
    }

    const lock = await acquireLock(uid, draftId, ["revision"], expectedDraftVersion);
    if ("submitted" in lock) return existingResult(lock.submitted);
    const claimId = lock.draft.claimId;

    let out: TxOutcome;
    let newFiles = new Map<string, NewFile>();
    let copies: Awaited<ReturnType<typeof prepareNewFiles>>["copies"] = [];
    try {
      ({ files: newFiles, copies } = await prepareNewFiles({ draftId, claimId, lockId: lock.lockId, form, slots: lock.slots }));
      const existing = await readExisting(claimId, existingRefs(form));
      const sigs = submissionSignatures(draftId, lock.version, form, fileFacts(form, newFiles, existing));
      // 6.9.7: per-receipt runRef (never part of the submission key: `sigs` is computed from `form` only).
      const stats = statReceipts(input, form, newFiles);
      // 6.9.7 복구 순서 (same as submitClaim): decision record first, then only with the lock intact commit again.
      out = await commitWithRecovery(
        { uid, draftId, kinds: ["revision"], key: sigs.key, lockId: lock.lockId, version: lock.version },
        (tx, mode) => resubmitTx(tx, { uid, ip, draftId, claimId, lockId: lock.lockId, version: lock.version, form, newFiles, sigs, stats, mode, confirmation }),
      );
    } catch (e) {
      await releaseLock(draftId, lock.lockId);
      throw e;
    }
    if (out.kind === "accepted") {
      await deleteUploads(newFiles);
    } else {
      await deleteCopies(copies);
    }
    return finishOutcome(out);
  },
);

async function existingResult(d: DraftDoc): Promise<SubmitResult> {
  const c = (await db.doc(`claims/${d.claimId}`).get()).data() as Claim | undefined;
  if (!c || d.resultRound === null) fail("internal", "claim_missing");
  return { ok: true, claimId: d.claimId, claimNo: c.claimNo, round: d.resultRound };
}

async function readExisting(claimId: string, ids: string[], tx?: Transaction): Promise<Map<string, ExistingFile>> {
  if (!ids.length) return new Map();
  const refs = ids.map((id) => db.doc(`claims/${claimId}/files/${id}`));
  const snaps = tx ? await tx.getAll(...refs) : await db.getAll(...refs);
  const out = new Map<string, ExistingFile>();
  snaps.forEach((s, i) => {
    const f = s.data() as ClaimFile | undefined;
    if (!f) invalid("file_not_in_claim", undefined, { fileId: ids[i] });
    out.set(ids[i], { fileId: ids[i], originalSha256: f.originalSha256, generation: String(f.generation) });
  });
  return out;
}

async function resubmitTx(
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
    confirmation?: string;
  },
): Promise<TxOutcome> {
  const { form, draftId, claimId } = a;
  const dRef = draftRef(draftId);
  const claimRef = db.doc(`claims/${claimId}`);
  const contactRef = db.doc(`claims/${claimId}/private/contact`);

  // ---- READS ----
  const d = await loadDraftInTx(tx, a.uid, draftId, ["revision"]);
  if (d.status === "submitted") {
    const c = (await tx.get(claimRef)).data() as Claim;
    return { kind: "accepted", claimId, claimNo: c.claimNo, round: d.resultRound ?? c.round };
  }
  assertLockOwned(d, a.lockId, a.version);
  const { emailKey } = requireVerified(d);
  const [claimSnap, contactSnap] = await Promise.all([tx.get(claimRef), tx.get(contactRef)]);
  const claim = claimSnap.data() as Claim | undefined;
  // Recheck the current status and round in the same transaction that changes the claim.
  assertRevisionCurrent(claim, d, draftId);
  if (!canRevise(claim.round)) precondition("revision_limit_reached");
  requireChangeConfirmation(draftId, d, claim, a.confirmation);
  const contact = contactSnap.data() as ClaimContact | undefined;
  const kept = new Set(d.keptFiles.map((f) => f.fileId));
  const current = new Set(claim.entries.flatMap((e) => e.fileIds));
  const exIds = existingRefs(form);
  if (exIds.some((id) => !kept.has(id) || !current.has(id))) invalid("file_not_kept");
  const existing = await readExisting(claimId, exIds, tx);
  const today = pacificDate(new Date());
  const decision = (await tx.get(decisionRef(a.sigs.key))).data();
  const org = await readOrg(tx, form);
  const limits = await readRejectLimits(tx, d, emailKey, a.ip, today);
  const quota = await readSubmitQuota(tx, a.uid, a.ip, today);
  const newRound = claim.round + 1;
  const receipts = reservationReceipts(draftId, form, a.newFiles, existing);
  // 1.17 ② 보조 판정: re-judged every round; evidence = new run (all-new photos) or the kept previous member value.
  const txn = await bindTxn(tx, { kind: "resubmit", draftId, claimId, form, stats: a.stats, claim });
  const reservations = await prepareReservations(tx, { claimId, round: newRound, receipts, mode: "resubmit", claimantEmailKey: claim.claimantEmailKey, txn });
  // 6.10: own-claim comparison against the claimant's OTHER claims (this claim's members are excluded).
  const parts = optionalParts(a.mode);
  const own =
    parts.ownDuplicates && reservations.ok
      ? await prepareOwnDuplicates(tx, { claimId, round: newRound, emailKey: claim.claimantEmailKey, receipts, ownEntries: claim.entries })
      : null;
  // 6.9.7: auto-read statistics of this round (only new photos of the revision draft were read).
  const ocrStats = parts.ocrStats && reservations.ok ? await prepareOcrStats(tx, { draftId, receipts: a.stats }) : null;
  const routing = await prepareDeptAssignment(tx, { committeeCode: form.committeeCode, departmentCode: form.departmentCode });

  // ---- DECIDE ----
  if (decision?.result === "rejected") {
    releaseLockInTx(tx, draftId);
    return { kind: "duplicate", conflicts: decision.conflicts as ReservationConflict[] };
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

  const movement = await tx.get(claimRef.collection("events").where("round", "==", claim.round));
  const oldRound = roundSnapshot(claim, movement.docs.map((doc) => doc.data() as ClaimEvent));

  // ---- WRITES ----
  const now = Timestamp.now();
  quota.commit();
  reservations.commit(tx);
  // New round's own-duplicate refs; earlier rounds keep theirs (6.10 다시 제출).
  own?.commit(tx);
  ocrStats?.commit(tx, { claimId, round: newRound, now });
  // 직전 회차를 rounds/{n}에 남긴다 (private/contact 사본 포함).
  const roundRef = claimRef.collection("rounds").doc(String(claim.round));
  tx.set(roundRef, oldRound);
  if (contact) tx.set(roundRef.collection("private").doc("contact"), contact);

  const entries = buildEntries(draftId, form, org);
  notifyPreviousApprover(tx, claimId, claim, "resubmitted");
  const routed = routing.commit(tx, {
    claimId,
    claimNo: claim.claimNo,
    round: newRound,
    isResubmit: true,
    previousAssigneeId: claim.assignee?.accountId,
    committeeName: org.committee!.name,
    departmentName: org.dept!.name,
    totalCents: form.totalCents,
    claimantName: form.claimant.nameKo,
  });
  const codes = [...new Set(entries.flatMap((e) => e.allocations.map((x) => x.itemCode)))];
  // usedCount는 그 청구에서 처음 쓰인 항목 코드만 1 올린다.
  const firstUse = codes.filter((c) => !claim.usedItemCodes.includes(c));
  tx.update(claimRef, {
    status: "dept_review",
    round: newRound,
    committeeCode: form.committeeCode,
    committeeName: org.committee!.name,
    departmentCode: form.departmentCode,
    departmentName: org.dept!.name,
    entries,
    totalCents: form.totalCents,
    duplicateWarnings: [...reservations.warnings, ...(own?.warnings ?? [])],
    ownDupCheck: ownDupCheckField(newRound, own ? own.status : "unchecked"),
    duplicateScan: { round: newRound, status: "pending", at: now },
    claimant: { nameKo: form.claimant.nameKo, nameEn: form.claimant.nameEn, email: claim.claimant.email, delivery: form.claimant.delivery },
    payee: form.payee ? { nameEn: form.payee.nameEn } : null,
    effectivePayee: form.effectivePayee,
    usedItemCodes: [...claim.usedItemCodes, ...firstUse],
    assignee: routed.assignee,
    assignmentVersion: nextAssignmentVersion(claim),
    currentAssigneeIds: routed.currentAssigneeIds,
    // 새 회차의 배정으로 다시 채운다: the previous department's approvers no longer see the current claim.
    viewerIds: routed.viewerIds,
    roundAssignments: FieldValue.delete(),
    approvals: { dept: null, chair: null, finance: null },
    rejection: null,
    restoreInfo: null,
    revisionDraftId: null,
    submittedAt: now,
    updatedAt: now,
  });
  // 6.8: the duplicate-scan job for the new round is created in the same commit.
  queueScanJobInTx(tx, claimId, newRound, now);
  tx.set(contactRef, contactDoc(form));
  for (const f of a.newFiles.values()) tx.create(claimRef.collection("files").doc(f.fileId), newFileDoc(f, newRound));
  tx.create(claimRef.collection("events").doc(), {
    type: "resubmitted",
    round: newRound,
    stage: "dept",
    actor: "claimant",
    reason: null,
    fromStatus: claim.status,
    toStatus: "dept_review",
    at: now,
  });
  for (const code of firstUse) tx.update(db.doc(`itemCodes/${code}`), { usedCount: FieldValue.increment(1) });
  tx.update(dRef, { status: "submitted", submittedAt: now, resultRound: newRound, lock: null });
  tx.set(decisionRef(a.sigs.key), {
    draftId,
    result: "accepted",
    claimId,
    round: newRound,
    conflicts: [],
    charged: false,
    at: now,
    expiresAt: Timestamp.fromMillis(now.toMillis() + 3 * 86400_000),
  });
  return { kind: "accepted", claimId, claimNo: claim.claimNo, round: newRound };
}
