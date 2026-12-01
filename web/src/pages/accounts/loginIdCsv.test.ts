import { describe, expect, it } from "vitest";
import { parseLoginIdCsv } from "./loginIdCsv";

describe("parseLoginIdCsv (9.13 일괄 변경)", () => {
  it("reads rows with an optional header, BOM and handover column", () => {
    const r = parseLoginIdCsv("﻿계정 코드,새 로그인 아이디,인계\r\nnew-life,NewLife@kepc.org,org_mailbox\nfinance, finance@kepc.org \n\nworship-chair,w@kepc.org,개인\n");
    expect(r.errors).toEqual([]);
    expect(r.rows).toEqual([
      { accountId: "new-life", newLoginId: "NewLife@kepc.org", handover: "org_mailbox" },
      { accountId: "finance", newLoginId: "finance@kepc.org", handover: null },
      { accountId: "worship-chair", newLoginId: "w@kepc.org", handover: "personal" },
    ]);
  });

  it("reports incomplete rows and unknown handover values by line", () => {
    const r = parseLoginIdCsv("a-b\nc-d,x@kepc.org,maybe\ne-f,y@kepc.org");
    expect(r.rows).toEqual([{ accountId: "e-f", newLoginId: "y@kepc.org", handover: null }]);
    expect(r.errors).toHaveLength(2);
    expect(r.errors[0]).toMatch(/^1번째 줄/);
    expect(r.errors[1]).toMatch(/^2번째 줄/);
  });
});
