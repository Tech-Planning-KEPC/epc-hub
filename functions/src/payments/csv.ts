// CSV export (design.md 12.2, 10.2 화면·출력별 정보, 10.4): finance/admin only, recent re-auth, audited.
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { db } from "../lib/firebase";
import { invalid } from "../lib/errors";
import { recheckStaffInTx, requireStaff } from "../lib/session";
import { writeAudit } from "../lib/audit";
import { pacificDate } from "../shared/time";
import type { ClaimStatus } from "../shared/constants";
import type { Claim, StampedActor } from "../shared/types";
import { claimRef, formatAddress, paymentRef, type PaymentDoc } from "./common";

export const CSV_REAUTH_SECONDS = 300;

/** Spreadsheet formula-injection guard (12.2): prefix ' when a value starts with = + - @ tab CR LF. */
export function guardCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /^[=+\-@\t\r\n]/.test(s) ? `'${s}` : s;
}

export function toCsv(rows: unknown[][]): string {
  const line = (r: unknown[]) => r.map((v) => `"${guardCell(v).replace(/"/g, '""')}"`).join(",");
  return "﻿" + rows.map(line).join("\r\n") + "\r\n";
}

const dollars = (cents: number) => (cents / 100).toFixed(2);
const tsDate = (t: { toMillis(): number } | null | undefined) => (t ? pacificDate(new Date(t.toMillis())) : "");
const approver = (a: StampedActor | null | undefined) => (a ? `${a.holderName ?? ""} (${a.accountId})` : "");

export const MONTHLY_HEADER = [
  "청구 번호", "회차", "영수증 순번", "영수증 날짜", "상호", "영수증 금액", "일부만 청구",
  "위원회", "부서", "항목 코드", "항목명", "사용 내역",
  "줄 금액", "청구 합계", "수표 금액",
  "청구인", "실제 수취인", "실제 수취인 보낼 곳", "수표 번호", "발송일", "디파짓 완료일",
  "부장 승인", "위원장 승인", "재정부 승인",
];

export const MONTHLY_GUIDE = [
  ["※ 합계를 낼 때는 '줄 금액' 열만 더하세요. '청구 합계'와 '수표 금액'은 같은 청구·같은 수표의 모든 줄에 반복됩니다."],
  ["※ '영수증 금액'은 한 영수증을 여러 항목으로 나눈 경우 줄마다 반복되므로 합산하지 마세요."],
];

/** One row per allocation line of each claim bundled in each non-void payment (12.2). */
export function monthlyRows(items: { p: PaymentDoc; claims: Claim[] }[]): unknown[][] {
  const rows: unknown[][] = [];
  for (const { p, claims } of items) {
    const sendTo = p.payee.delivery === "mail" ? formatAddress(p.payee.mailingAddress) : "교회 수령";
    for (const c of claims) {
      c.entries.forEach((e, ei) => {
        for (const a of e.allocations) {
          rows.push([
            c.claimNo, c.round, ei + 1, e.receiptDate, e.noMerchant || !e.merchant ? "(상호 없음)" : e.merchant,
            dollars(e.receiptAmountCents), e.claimedCents < e.receiptAmountCents ? `예 (${e.partialReason ?? ""})` : "",
            `${c.committeeCode} ${c.committeeName}`, `${c.departmentCode} ${c.departmentName}`, a.itemCode, a.itemName, a.description,
            dollars(a.amountCents), dollars(c.totalCents), dollars(p.totalCents),
            `${c.claimant.nameKo} (${c.claimant.nameEn})`, p.payee.nameEn, sendTo, p.checkNumber, p.sentOn,
            p.deposited ? tsDate(p.deposited.at) : "",
            approver(c.approvals?.dept), approver(c.approvals?.chair), approver(c.approvals?.finance),
          ]);
        }
      });
    }
  }
  return rows;
}

export const OPEN_STATUSES: ClaimStatus[] = [
  "dept_review", "chair_review", "finance_review", "check_pending", "check_sent", "rejected",
];

const STATUS_KO: Record<string, string> = {
  dept_review: "부장 승인 대기",
  chair_review: "위원장 승인 대기",
  finance_review: "재정부 확인 대기",
  check_pending: "수표 발송 대기",
  check_sent: "디파짓 대기",
  rejected: "반려 (청구자 수정 대기)",
};

export const OPEN_HEADER = [
  "청구 번호", "회차", "상태", "현재 담당", "위원회", "부서", "청구인", "실제 수취인", "청구 합계",
  "제출일", "수표 번호", "수표 발송일", "반려일", "반려 사유",
];

export function openRows(claims: { id: string; c: Claim }[], payments: Map<string, PaymentDoc>): unknown[][] {
  return claims.map(({ c }) => {
    const p = c.paymentId ? payments.get(c.paymentId) : undefined;
    const who =
      c.status === "rejected" ? "청구자" :
      c.assignee?.role === "finance" || c.status === "finance_review" || c.status === "check_pending" ? "재정부" :
      c.status === "check_sent" ? "청구자 (디파짓)" :
      c.assignee?.accountId ?? "관리자 대기열";
    return [
      c.claimNo, c.round, STATUS_KO[c.status] ?? c.status, who,
      `${c.committeeCode} ${c.committeeName}`, `${c.departmentCode} ${c.departmentName}`,
      `${c.claimant.nameKo} (${c.claimant.nameEn})`, c.effectivePayee.nameEn, dollars(c.totalCents),
      tsDate(c.submittedAt), p?.checkNumber ?? "", p?.sentOn ?? "",
      c.status === "rejected" ? tsDate(c.rejection?.at) : "", c.status === "rejected" ? c.rejection?.reason ?? "" : "",
    ];
  });
}

const schema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("monthly"), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }),
  z.object({ kind: z.literal("open") }),
]);

export const exportCsvDef = defineCallable({ schema }, async (data, req) => {
  const session = await requireStaff(req, { types: ["finance", "admin"], recentAuthSeconds: CSV_REAUTH_SECONDS });
  let rows: unknown[][];
  let fileName: string;
  let count: number;
  if (data.kind === "monthly") {
    const snap = await db
      .collection("payments")
      .where("sentOn", ">=", `${data.month}-01`)
      .where("sentOn", "<=", `${data.month}-31`)
      .get();
    const pays = snap.docs
      .map((d) => d.data() as PaymentDoc)
      .filter((p) => p.status !== "void")
      .sort((a, b) => a.sentOn.localeCompare(b.sentOn) || a.checkNumber.localeCompare(b.checkNumber, "en", { numeric: true }));
    const items: { p: PaymentDoc; claims: Claim[] }[] = [];
    for (const p of pays) {
      const cs = await db.getAll(...p.claimIds.map(claimRef));
      items.push({ p, claims: cs.filter((s) => s.exists).map((s) => s.data() as Claim) });
    }
    const body = monthlyRows(items);
    count = body.length;
    rows = [MONTHLY_HEADER, ...MONTHLY_GUIDE, ...body];
    fileName = `expense-claims-${data.month}.csv`;
  } else if (data.kind === "open") {
    const snap = await db.collection("claims").where("status", "in", OPEN_STATUSES).get();
    const claims = snap.docs
      .map((d) => ({ id: d.id, c: d.data() as Claim }))
      .sort((a, b) => a.c.claimNo.localeCompare(b.c.claimNo));
    const payIds = [...new Set(claims.map((x) => x.c.paymentId).filter((x): x is string => !!x))];
    const paySnaps = payIds.length ? await db.getAll(...payIds.map(paymentRef)) : [];
    const payments = new Map(paySnaps.filter((s) => s.exists).map((s) => [s.id, s.data() as PaymentDoc]));
    const body = openRows(claims, payments);
    count = body.length;
    rows = [OPEN_HEADER, ...body];
    fileName = `open-claims-${pacificDate(new Date())}.csv`;
  } else {
    invalid("invalid_input");
  }
  // 9.12: re-check the login right before handing the CSV out, and write the export record in the same
  // transaction, so a login retired/suspended during a long export gets nothing and leaves no audit credit.
  await db.runTransaction(async (tx) => {
    await recheckStaffInTx(tx, session);
    writeAudit(tx, {
      action: "csv.export",
      actor: { accountId: session.accountId, authUid: session.uid },
      target: null,
      details: { kind: data.kind, month: data.kind === "monthly" ? data.month : null, rows: count },
    });
  });
  return { fileName, content: toCsv(rows), rows: count };
});
