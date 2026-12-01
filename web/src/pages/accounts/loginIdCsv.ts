// Parser for the 로그인 아이디 일괄 변경 CSV (design 9.13 adminBulkChangeLoginIds). Pure, unit-tested.

/** CSV: 계정 코드,새 로그인 아이디[,인계(org_mailbox|personal)] — header optional, one row per account. */
export function parseLoginIdCsv(text: string): { rows: { accountId: string; newLoginId: string; handover?: "org_mailbox" | "personal" | null }[]; errors: string[] } {
  const rows: { accountId: string; newLoginId: string; handover?: "org_mailbox" | "personal" | null }[] = [];
  const errors: string[] = [];
  text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l, idx) => ({ line: l.trim(), lineNo: idx + 1 })) // keep the real file line number for messages
    .filter((x) => x.line)
    .forEach(({ line, lineNo }, i) => {
      const f = line.split(",").map((x) => x.trim().replace(/^"|"$/g, ""));
      if (i === 0 && /계정|account/i.test(f[0] ?? "")) return; // header (first non-empty line)
      if (f.length < 2 || !f[0] || !f[1]) {
        errors.push(`${lineNo}번째 줄: 계정 코드와 새 로그인 아이디가 필요합니다.`);
        return;
      }
      const h = (f[2] ?? "").toLowerCase();
      const handover = !h ? null : h === "org_mailbox" || h === "직책" ? "org_mailbox" : h === "personal" || h === "개인" ? "personal" : undefined;
      if (handover === undefined) {
        errors.push(`${lineNo}번째 줄: 인계 열은 org_mailbox(직책) 또는 personal(개인)이어야 합니다.`);
        return;
      }
      rows.push({ accountId: f[0], newLoginId: f[1], handover });
    });
  return { rows, errors };
}
