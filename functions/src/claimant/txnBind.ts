// 1.17 ② 보조 판정 evidence binding for submitClaim / resubmitClaim (design.md 6.8 "출처"). Read phase only.
// The mode is re-read here, right before the reservation decision (30th review F3); when it does not allow judging,
// nothing is read and nothing is stored on the members.
import type { Transaction } from "firebase-admin/firestore";
import type { Claim } from "../shared/types";
import { txnModeAllows } from "../lib/txnMatch";
import type { StatReceipt } from "../ocr/stats";
import type { ReservationTxn } from "../duplicates/reserve";
import { bindResubmitEvidence, bindSubmitEvidence, readTxnContext, type BindCard } from "../duplicates/txnJudge";
import type { NormalizedForm } from "./form";

export async function bindTxn(
  tx: Transaction,
  a: { kind: "submit" | "resubmit"; draftId: string; claimId: string; form: NormalizedForm; stats: StatReceipt[]; claim?: Pick<Claim, "entries"> },
): Promise<ReservationTxn> {
  const ctx = await readTxnContext(tx, a.form.departmentCode);
  if (!txnModeAllows(ctx.mode, "judge")) return { ctx, evidence: new Map() };
  // statReceipts lists the receipts in form order (pipeline.ts).
  const cards: BindCard[] = a.form.receipts.map((r, i) => ({ receiptId: r.receiptId, files: r.files, stat: a.stats[i] }));
  const evidence =
    a.kind === "submit"
      ? await bindSubmitEvidence(tx, a.draftId, cards)
      : await bindResubmitEvidence(tx, { draftId: a.draftId, claimId: a.claimId, claim: a.claim!, cards });
  return { ctx, evidence };
}
