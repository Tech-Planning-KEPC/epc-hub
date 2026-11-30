// [중복 아님 확인] and [후보 계산 결과 확인] (design 6.8, 11 confirmNotDuplicate / acknowledgeScanResult).
import { z } from "zod";
import type { Claim, ClaimFile } from "../shared/types";
import type { ClaimStatus } from "../shared/constants";
import { LIMITS } from "../shared/constants";
import { defineCallable } from "../lib/callable";
import { actorOf, recheckStaffInTx, requireStaff } from "../lib/session";
import { writeAudit } from "../lib/audit";
import { db, Timestamp } from "../lib/firebase";
import { verifyToken } from "../lib/links";
import { invalid, notFound, precondition } from "../lib/errors";
import { merchantCountKey, metaKeyOf, refs } from "./keys";
import type { ConfirmationRecord, SummaryDoc } from "./model";
import { SNAPSHOT_PURPOSE, type SnapshotPayload } from "./candidates";

/** Finance can confirm / acknowledge while the claim is still under review in the current round. */
const OPEN: ClaimStatus[] = ["dept_review", "chair_review", "finance_review"];

function changed(): never {
  return precondition("candidates_changed", "후보가 바뀌었습니다. 다시 확인해 주세요.");
}

export const confirmNotDuplicateDef = defineCallable(
  {
    schema: z.object({
      claimId: z.string().min(1).max(128),
      snapshot: z.string().min(1).max(4096),
      memo: z.string().trim().max(LIMITS.reasonMaxLen).optional(),
    }),
  },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["finance"] });
    const p = verifyToken<SnapshotPayload>(data.snapshot, SNAPSHOT_PURPOSE);
    if (!p || p.c !== data.claimId || p.a !== s.accountId) invalid("snapshot_invalid", "확인 화면 정보가 올바르지 않습니다. 화면을 새로 열어 주세요.");

    return db.runTransaction(async (tx) => {
      const claim = (await tx.get(refs.claim(p.c))).data() as Claim | undefined;
      if (!claim) notFound("claim_not_found");
      if (!OPEN.includes(claim.status)) precondition("claim_not_in_review", "검토 중인 청구가 아닙니다.");
      if (claim.round !== p.r) changed();
      const e = claim.entries.find((x) => x.receiptId === p.rid);
      if (!e) changed();
      if (!e.duplicateException) precondition("not_exception_receipt", "중복 예외 요청이 없는 영수증입니다.");
      const metaKey = metaKeyOf(e.receiptDate, e.receiptAmountCents);
      if (metaKey !== p.k || e.fileIds.join("|") !== p.fids.join("|")) changed();
      const [sumSnap, ...fileSnaps] = await Promise.all([tx.get(refs.summary(metaKey)), ...e.fileIds.map((f) => tx.get(refs.file(p.c, f)))]);
      const hashes = fileSnaps.map((f) => (f.data() as ClaimFile | undefined)?.originalSha256 ?? "");
      if (hashes.join("|") !== p.fh.join("|")) changed();
      // The version moves on any member add/remove and on any member's evidence change, so equality means the
      // finance account saw exactly the current candidate set (6.8 화면 스냅샷).
      if (((sumSnap.data() as SummaryDoc | undefined)?.version ?? 0) !== p.v) changed();
      const u = await recheckStaffInTx(tx, s);

      const rec: ConfirmationRecord = {
        round: p.r,
        receiptId: p.rid,
        fileIds: p.fids,
        fileHashes: p.fh,
        metaKey,
        merchantKey: merchantCountKey(e.merchantKey),
        version: p.v,
        memberCount: p.cnt,
        memberIdsHash: p.h,
        by: actorOf(s, u),
        at: Timestamp.now(),
        memo: data.memo || null,
      };
      tx.set(refs.review(p.c), { claimId: p.c, confirmations: { [String(p.r)]: { [p.rid]: rec } } }, { merge: true });
      writeAudit(tx, {
        action: "duplicate.confirmNotDuplicate",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `claims/${p.c}`,
        reason: data.memo || null,
        details: { round: p.r, receiptId: p.rid, version: p.v, memberCount: p.cnt, memberIdsHash: p.h },
      });
      return { ok: true, at: rec.at.toMillis() };
    });
  },
);

export const acknowledgeScanResultDef = defineCallable(
  {
    schema: z.object({
      claimId: z.string().min(1).max(128),
      round: z.number().int().min(1).max(LIMITS.maxRounds),
      memo: z.string().trim().min(10).max(LIMITS.reasonMaxLen),
    }),
  },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["finance"] });
    return db.runTransaction(async (tx) => {
      const claim = (await tx.get(refs.claim(data.claimId))).data() as Claim | undefined;
      if (!claim) notFound("claim_not_found");
      if (!OPEN.includes(claim.status)) precondition("claim_not_in_review", "검토 중인 청구가 아닙니다.");
      if (claim.round !== data.round) precondition("round_changed", "청구 회차가 바뀌었습니다. 화면을 새로 열어 주세요.");
      const scan = claim.duplicateScan;
      if (!scan || scan.round !== data.round || (scan.status !== "partial" && scan.status !== "failed")) {
        precondition("scan_not_ackable", "부분 결과나 실패일 때만 확인할 수 있습니다.");
      }
      const u = await recheckStaffInTx(tx, s);
      const at = Timestamp.now();
      tx.set(
        refs.review(data.claimId),
        { claimId: data.claimId, scanAck: { [String(data.round)]: { status: scan.status, memo: data.memo, by: actorOf(s, u), at } } },
        { merge: true },
      );
      writeAudit(tx, {
        action: "duplicate.acknowledgeScanResult",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `claims/${data.claimId}`,
        reason: data.memo,
        details: { round: data.round, status: scan.status },
      });
      return { ok: true };
    });
  },
);
