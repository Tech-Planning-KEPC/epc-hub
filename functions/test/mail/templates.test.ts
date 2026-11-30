import { describe, expect, it } from "vitest";
import { MAIL_TYPES, type MailType } from "../../src/shared/mailTypes";
import { template } from "../../src/mail/templates";
import { render, CC_NOTE, FOOTER } from "../../src/mail/layout";

describe("templates", () => {
  it("every MAIL_TYPES key renders text + html with the footer and escapes HTML", () => {
    for (const type of Object.keys(MAIL_TYPES) as MailType[]) {
      for (const cc of [false, true]) {
        const out = template(type)({
          data: { claimNo: "<b>2026-1</b>", totalCents: 100, items: [], accountIds: [], claimNos: ["1"], round: 1, stage: "dept" },
          cc,
          base: "https://x.test",
          claimId: "c1",
          links: { view: "https://x.test/claim/view#t=v" },
          items: [],
          depositLink: null,
          oneTimeLink: "https://x.test/one#t=o",
        });
        const r = render(out.subject, out.blocks, { cc, churchName: "교회" });
        expect(r.text).toContain(FOOTER);
        expect(r.html).not.toContain("<b>2026-1</b>");
        expect(r.text.startsWith(CC_NOTE)).toBe(cc);
      }
    }
  });

  it("approval request subject marks resubmissions", () => {
    const out = template("approval_request")({
      data: { claimNo: "2026-0042", stage: "dept", round: 3, isResubmit: true },
      cc: false, base: "", claimId: "c", links: {}, items: [], depositLink: null, oneTimeLink: null,
    });
    expect(out.subject).toContain("재제출 (3회차)");
  });

  const ctx = (data: Record<string, unknown>, links: Record<string, string> = {}) => ({
    data, cc: false, base: "https://x.test", claimId: "c1", links, items: [], depositLink: "https://x.test/claim/deposit#t=d", oneTimeLink: null,
  });
  const text = (type: MailType, c: ReturnType<typeof ctx>) => {
    const out = template(type)(c);
    return render(out.subject, out.blocks, { cc: false, churchName: "교회" }).text;
  };

  it("deposit reminder tells the claimant to ignore it if already confirmed (6.4)", () => {
    expect(text("deposit_reminder", ctx({ checkNumber: "1", totalCents: 100, claimNos: ["1"] }))).toContain(
      "이미 디파짓 완료를 누르셨다면 이 메일은 무시하세요.",
    );
  });

  it("30/83-day mails never ask a round-10 claimant to edit and resubmit (6.6)", () => {
    const links = { view: "https://x.test/v", cancel: "https://x.test/c" };
    for (const type of ["claim_reject_reminder_30", "claim_autocancel_warning_83"] as MailType[]) {
      const last = text(type, ctx({ claimNo: "2026-1", round: 10 }, links));
      expect(last).toContain("더 이상 다시 제출할 수 없습니다");
      expect(last).not.toContain("수정해서 다시 제출");
      const early = text(type, ctx({ claimNo: "2026-1", round: 2 }, { ...links, edit: "https://x.test/e" }));
      expect(early).not.toContain("더 이상 다시 제출할 수 없습니다");
      expect(early).toContain("수정해서 다시 제출");
    }
  });

  it("generic scheduled-job failure mail links to an existing admin screen", () => {
    const out = template("job_failed")({ ...ctx({ job: "someJob", error: "boom" }), cc: false });
    const urls = out.blocks.flatMap((b) => ("link" in b && b.link ? [b.link.url] : []));
    expect(urls).toEqual(["https://x.test/admin/audit"]);
  });
});
