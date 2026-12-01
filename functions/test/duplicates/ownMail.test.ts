// Approval-request mail marker for own-claim duplicate suspicion (design 8.2: "중복 의심" + current link only).
import { describe, expect, it } from "vitest";
import { cancelReason, type JobDoc, type SendContext } from "../../src/mail/recheck";
import { template } from "../../src/mail/templates";

const job: JobDoc = {
  eventId: "e1",
  type: "approval_request",
  claimId: "C",
  paymentId: null,
  address: "x@example.com",
  role: "to",
  source: { kind: "address", accountId: null, holderRound: null } as any,
  status: "queued",
  attempts: 0,
  leaseId: null,
  unknownRetried: false,
};

const claim = (warnings: unknown[]) =>
  ({
    status: "dept_review",
    round: 1,
    assignee: { stage: "dept", accountId: "training-support" },
    duplicateWarnings: warnings,
  }) as any;

function render(ctx: SendContext) {
  const data = { ...(ctx.event.data as object), ...(ctx.live ?? {}) };
  return template("approval_request" as any)({ data, cc: false, base: "https://app", claimId: "C", links: {}, items: [], depositLink: null, oneTimeLink: null });
}

describe("approval_request mail", () => {
  const event = { type: "approval_request", data: { claimNo: "2026-0042", stage: "dept", round: 1, departmentName: "훈련지원부", committeeName: "전도위원회", totalCents: 3000, claimantName: "홍길동" } } as any;

  it("shows '중복 의심' and only the current claim link when the claim has an own_* warning", async () => {
    const ctx: SendContext = {
      event,
      claim: claim([{ receiptId: "rC", kind: "own_strong", reason: "나머지 금액 청구", prevClaimNo: "2026-0012" }]),
      payment: null,
      mail: {} as any,
    };
    expect(await cancelReason(job, ctx)).toBeNull();
    const out = render(ctx);
    const text = JSON.stringify(out);
    expect(text).toContain("중복 의심");
    expect(text).not.toContain("2026-0012");
    expect(text).not.toContain("나머지 금액");
    expect(text).toContain("https://app");
  });

  it("no marker without own warnings", async () => {
    const ctx: SendContext = { event, claim: claim([{ receiptId: "rC", kind: "override", reason: "x" }]), payment: null, mail: {} as any };
    expect(await cancelReason(job, ctx)).toBeNull();
    expect(JSON.stringify(render(ctx))).not.toContain("중복 의심");
  });
});
