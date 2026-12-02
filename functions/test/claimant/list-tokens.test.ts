// List-origin view tokens (design 10.3 목록 토큰): follow-ups and receipt URLs never outlive the list.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/claims/routing", async () => (await import("./fakes")).routingModule);
vi.mock("../../src/duplicates/reserve", async () => (await import("./fakes")).reserveModule);
vi.mock("../../src/payments/eligibility", async () => (await import("./fakes")).eligibilityModule);

import { resetEmulators } from "../helpers";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { expIn, signToken, verifyToken } from "../../src/lib/links";
import { LINK_TTL_DAYS } from "../../src/shared/constants";
import { fake } from "./fakes";
import { H, errReason, req, seedOrg, submitSimple } from "./util";
import { draftRef, newDraftDoc } from "../../src/claimant/drafts";
import { mintListViewToken } from "../../src/claimant/tokens";

const EMAIL = "hong@example.com";

beforeEach(async () => {
  await resetEmulators();
  fake.reset();
  await bucket().deleteFiles({ force: true }).catch(() => undefined);
  await seedOrg();
});

async function submitted() {
  const { res } = await submitSimple("anon-1", EMAIL, 1);
  if (!res.ok) throw new Error("submit failed");
  return res.claimId;
}

async function reject(claimId: string) {
  await db.doc(`claims/${claimId}`).update({
    status: "rejected",
    assignee: null,
    currentAssigneeIds: [],
    rejection: { stage: "chair", accountId: "evangelism-chair", authUid: "u", holderRound: 1, holderName: "이위원장", reason: "금액 확인 필요", at: Timestamp.now() },
  });
}

/** List the claims of EMAIL through a code-verified lookup draft verified `agoMs` ago. */
async function listed(agoMs = 60_000) {
  const verifiedAt = Timestamp.fromMillis(Date.now() - agoMs);
  const draftId = "d_lookuptok000001";
  await draftRef(draftId).set(
    newDraftDoc("lookup", "anon-5", "", {
      email: EMAIL,
      emailKey: EMAIL,
      emailVerifiedAt: verifiedAt,
      emailVerifiedBy: "code",
      expiresAt: Timestamp.fromMillis(verifiedAt.toMillis() + 30 * 60_000),
    }),
  );
  return H.listMyClaims(req({ draftId }, "anon-5"));
}

const mailToken = (p: string, c: string, v = 1) => signToken({ p, c, v, exp: expIn(LINK_TTL_DAYS.view) });

describe("list-origin view tokens", () => {
  it("cap edit/cancel tokens at the list expiry and report listExpiresAt; mail tokens keep their lifetimes", async () => {
    const claimId = await submitted();
    await reject(claimId);
    const list = await listed(25 * 60_000); // 5 minutes left
    const row = list.groups.todo[0];
    expect(row.claimId).toBe(claimId);
    const exp = Math.floor(list.expiresAt / 1000);

    const v = await H.getMyClaim(req({ token: row.token }));
    expect(v.listExpiresAt).toBe(exp * 1000);
    expect(verifyToken<any>(v.actions.editToken!, "edit").exp).toBe(exp);
    expect(verifyToken<any>(v.actions.cancelToken!, "cancel").exp).toBe(exp);
    // Follow-ups still work while the list lives.
    expect((await H.startClaimCancel(req({ token: v.actions.cancelToken! }, "anon-5"))).draftId).toMatch(/^d_/);

    const m = await H.getMyClaim(req({ token: mailToken("view", claimId) }));
    expect(m.listExpiresAt).toBeNull();
    const editExp = verifyToken<any>(m.actions.editToken!, "edit").exp;
    expect(Math.abs(editExp - expIn(LINK_TTL_DAYS.edit))).toBeLessThan(5);
  });

  it("caps the deposit token too", async () => {
    const claimId = await submitted();
    await db.doc("payments/pay1").set({ status: "sent", checkNumber: "1001", issuedDate: "2026-11-30", claimIds: [claimId], payee: { delivery: "pickup" } });
    await db.doc(`claims/${claimId}`).update({ status: "check_sent", paymentId: "pay1" });
    const list = await listed();
    const v = await H.getMyClaim(req({ token: list.groups.todo[0].token }));
    expect(verifyToken<any>(v.actions.depositToken!, "deposit")).toMatchObject({ pay: "pay1", exp: Math.floor(list.expiresAt / 1000) });
    const m = await H.getMyClaim(req({ token: mailToken("view", claimId) }));
    expect(verifyToken<any>(m.actions.depositToken!, "deposit").exp).toBeGreaterThan(expIn(LINK_TTL_DAYS.deposit) - 5);
  });

  it("receipt URL lives min(5 minutes, what is left of the list)", async () => {
    const claimId = await submitted();
    const fileId = ((await db.doc(`claims/${claimId}`).get()).data() as any).entries[0].fileIds[0];
    const short = await listed(28 * 60_000); // ~2 minutes left
    const r = await H.getMyReceiptUrl(req({ token: short.groups.active[0].token, fileId }));
    expect(r.expiresInSeconds).toBeLessThanOrEqual(120);
    expect(r.expiresInSeconds).toBeGreaterThan(100);
    const long = await listed(60_000);
    expect((await H.getMyReceiptUrl(req({ token: long.groups.active[0].token, fileId }))).expiresInSeconds).toBe(300);
    expect((await H.getMyReceiptUrl(req({ token: mailToken("view", claimId), fileId }))).expiresInSeconds).toBe(300);
  });

  it("an expired list token is refused, and a linkVersion bump refuses the list token and its follow-ups", async () => {
    const claimId = await submitted();
    const c = (await db.doc(`claims/${claimId}`).get()).data() as any;
    expect(await errReason(H.getMyClaim(req({ token: mintListViewToken(claimId, c, Date.now() - 1000) })))).toBe("link_invalid");

    await reject(claimId);
    const list = await listed();
    const v = await H.getMyClaim(req({ token: list.groups.todo[0].token }));
    await db.doc(`claims/${claimId}`).update({ linkVersion: 2 });
    expect(await errReason(H.getMyClaim(req({ token: list.groups.todo[0].token })))).toBe("link_revoked");
    expect(await errReason(H.startClaimCancel(req({ token: v.actions.cancelToken! }, "anon-5")))).toBe("link_revoked");
    expect(await errReason(H.startClaimRevision(req({ token: v.actions.editToken! }, "anon-5")))).toBe("link_revoked");
    // Listing again hands out tokens of the new version.
    const again = await listed();
    expect(verifyToken<any>(again.groups.todo[0].token, "view").v).toBe(2);
  });
});
