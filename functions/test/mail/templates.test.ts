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
});
