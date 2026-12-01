// checkOwnDuplicates and the shared own-claim engine (design 6.10, 8.1 본인 청구 중복 확인, 14장 본인 중복 확인 row).
import { beforeEach, describe, expect, it } from "vitest";
import { resetEmulators } from "../helpers";
import { db, Timestamp } from "../../src/lib/firebase";
import { sha256Hex } from "../../src/lib/links";
import { metaKeyOf, memberIdOf } from "../../src/duplicates/keys";
import { duplicatesHandlers as H } from "../../src/duplicates/handlers";
import { checkOwnDuplicatesDef, OWN_CHECK_OPTIONS } from "../../src/duplicates/ownCheck";
import { classifyOwn, findOwnMatches, OWN_DUP, plainReader, progressOf, type OwnReader } from "../../src/duplicates/own";
import { release, reserve, summary } from "./fixtures";
import { anonReq, bareClaim, gateOff, gateOn, memberDoc, ownClaim, verifiedDraft, writeAll } from "./ownFixtures";

beforeEach(async () => {
  await resetEmulators();
});

const ME = "me@example.com";
const card = (cardId: string, over: Partial<{ receiptDate: string; receiptAmount: string; merchant: string | null; noMerchant: boolean }> = {}) => ({
  cardId,
  receiptDate: "2026-10-01",
  receiptAmount: "50.00",
  merchant: "Costco",
  noMerchant: false,
  ...over,
});
const r = (receiptId: string, merchant: string | null, amount = 5000, date = "2026-10-01") => ({
  receiptId,
  date,
  amount,
  merchant,
  files: [{ fileId: `f_${receiptId}_${Math.random().toString(36).slice(2, 8)}` }],
});

async function check(cards: ReturnType<typeof card>[], opts: { uid?: string; email?: string; draftId?: string; extra?: object } = {}) {
  const uid = opts.uid ?? "anon-own";
  const draftId = opts.draftId ?? (await verifiedDraft(uid, opts.email ?? ME));
  return H.checkOwnDuplicates(anonReq({ draftId, cards, ...(opts.extra ?? {}) }, uid));
}

async function errReason(p: Promise<unknown>) {
  try {
    await p;
  } catch (e: any) {
    return e?.details?.reason ?? e?.message;
  }
  return "no_error";
}

describe("checkOwnDuplicates: gate, session, protection", () => {
  it("feature gate off (or missing) => nothing is compared", async () => {
    await ownClaim("p1", ME, [r("r1", "Costco")]);
    expect(await check([card("k1")])).toEqual({ enabled: false, results: [] });
    await gateOff();
    expect(await check([card("k1")])).toEqual({ enabled: false, results: [] });
  });

  it("refuses before e-mail verification, other people's drafts, and non-open drafts", async () => {
    await gateOn();
    const unverified = await verifiedDraft("anon-own", ME, { verified: false });
    expect(await errReason(check([card("k1")], { draftId: unverified }))).toBe("email_not_verified");
    const other = await verifiedDraft("anon-other", ME);
    expect(await errReason(check([card("k1")], { draftId: other }))).toBe("draft_not_owned");
    const d = await verifiedDraft("anon-own", ME);
    await db.doc(`drafts/${d}`).update({ status: "cleaning" });
    expect(await errReason(check([card("k1")], { draftId: d }))).toBe("draft_expired");
    const s = await verifiedDraft("anon-own", ME);
    await db.doc(`drafts/${s}`).update({ status: "submitted" });
    expect(await errReason(check([card("k1")], { draftId: s }))).toBe("draft_not_open");
  });

  it("App Check is always enforced and no secret is mounted", () => {
    expect(OWN_CHECK_OPTIONS.enforceAppCheck).toBe(true);
    expect((checkOwnDuplicatesDef.fn as any).__endpoint.secretEnvironmentVariables).toEqual([]);
  });

  it("limits: anonymous UID 60 per 10 minutes, draft 300 per day", async () => {
    await gateOn();
    const draftId = await verifiedDraft("anon-rate", ME);
    for (let i = 0; i < 60; i++) await check([card("k1")], { uid: "anon-rate", draftId });
    expect(await errReason(check([card("k1")], { uid: "anon-rate", draftId }))).toBe("rate_limited");

    // The draft's daily budget (pre-filled to 300) is charged per draft, not per UID.
    const d2 = await verifiedDraft("anon-rate2", ME);
    const windowStart = Math.floor(Date.now() / 1000 / 86400) * 86400;
    await db.doc(`rateLimits/${sha256Hex(`ownDup:draft:${d2}`).slice(0, 40)}`).set({ windowStart, count: 300, expiresAt: Timestamp.now() });
    expect(await errReason(check([card("k1")], { uid: "anon-rate2", draftId: d2 }))).toBe("rate_limited");
  });
});

describe("checkOwnDuplicates: what is compared", () => {
  beforeEach(gateOn);

  it("only the draft's own email key; other people's claims never appear; the screen's email is ignored", async () => {
    await ownClaim("other1", "someone@example.com", [r("r1", "Costco")], { claimNo: "2026-0099" });
    let res = await check([card("k1")], { extra: { email: "someone@example.com" } });
    expect(res.results[0]).toMatchObject({ cardId: "k1", status: "checked", matches: [], more: 0, partial: false });
    expect(JSON.stringify(res)).not.toContain("2026-0099");

    await ownClaim("mine1", ME, [r("r1", "COSTCO #12")], { claimNo: "2026-0012", submittedAt: Timestamp.fromMillis(Date.UTC(2026, 9, 5, 18)) });
    res = await check([card("k1")], { extra: { email: "someone@example.com" } });
    expect(res.results[0].matches).toEqual([{ strength: "strong", claimNo: "2026-0012", submittedOn: "2026-10-05", progress: "in_progress" }]);
    expect(JSON.stringify(res)).not.toContain("2026-0099");
  });

  it("strong vs weak; weak never returns the previous merchant; different merchants do not match", async () => {
    await ownClaim("pa", ME, [r("ra", null)], { claimNo: "2026-0001" }); // [상호 없음]
    await ownClaim("pb", ME, [r("rb", "Target")], { claimNo: "2026-0002" });
    const res = await check([card("k1"), card("k2", { merchant: null, noMerchant: true })]);
    const k1 = res.results.find((x) => x.cardId === "k1")!;
    const k2 = res.results.find((x) => x.cardId === "k2")!;
    // k1 (Costco) vs pa (none) = weak; vs pb (Target) = no match.
    expect(k1.matches.map((m) => [m.claimNo, m.strength])).toEqual([["2026-0001", "weak"]]);
    // k2 (none) vs both = weak.
    expect(k2.matches.map((m) => m.strength)).toEqual(["weak", "weak"]);
    expect(JSON.stringify(res).toLowerCase()).not.toContain("target");
  });

  it("partially claimed receipts match on the receipt total; cancelled / released members are not compared", async () => {
    await ownClaim("pp", ME, [{ ...r("r1", "Costco"), amount: 5000 }], { claimNo: "2026-0003" });
    await db.doc("claims/pp").update({ "entries": (await db.doc("claims/pp").get()).get("entries").map((e: any) => ({ ...e, claimedCents: 2000, partialReason: "개인 구매분" })) });
    let res = await check([card("k1")]);
    expect(res.results[0].matches.map((m) => m.claimNo)).toEqual(["2026-0003"]);

    await release("pp"); // cancel: members released
    res = await check([card("k1")]);
    expect(res.results[0].matches).toEqual([]);
  });

  it("progress labels: in progress / rejected / check pending / paid", () => {
    expect(progressOf("dept_review")).toBe("in_progress");
    expect(progressOf("finance_review")).toBe("in_progress");
    expect(progressOf("rejected")).toBe("rejected");
    expect(progressOf("check_pending")).toBe("check_pending");
    expect(progressOf("check_sent")).toBe("paid");
    expect(progressOf("deposited")).toBe("paid");
  });

  it("classification uses the 6.8 normalization (same helper as the submit check)", () => {
    expect(classifyOwn("costco", "costco")).toBe("strong");
    expect(classifyOwn("costco", "NONE")).toBe("weak");
    expect(classifyOwn(null, "costco")).toBe("weak");
    expect(classifyOwn("costco", "target")).toBeNull();
  });

  it("cards with unusable values are 'invalid' and not queried", async () => {
    const res = await check([card("k1", { receiptAmount: "abc" }), card("k2", { merchant: "  " }), card("k3", { receiptDate: "2026-13-40" })]);
    expect(res.results.map((x) => x.status)).toEqual(["invalid", "invalid", "invalid"]);
  });

  it("a revision draft does not match the claim being revised", async () => {
    await ownClaim("rev1", ME, [r("r1", "Costco")], { status: "rejected" });
    const draftId = await verifiedDraft("anon-own", ME, { kind: "revision", claimId: "rev1" });
    const res = await check([card("k1")], { draftId });
    expect(res.results[0].matches).toEqual([]);
    await ownClaim("rev2", ME, [r("r1", "Costco")], { claimNo: "2026-0777" });
    const res2 = await check([card("k1")], { draftId });
    expect(res2.results[0].matches.map((m) => m.claimNo)).toEqual(["2026-0777"]);
  });
});

describe("read budget (6.10 처리 흐름 3, 4)", () => {
  beforeEach(gateOn);

  it("5 matches + exact '외 N건' when complete; 21st member => partial without a count", async () => {
    const t0 = Date.UTC(2026, 9, 10);
    // 20 own members of one key, 20 claims.
    const items = Array.from({ length: 20 }, (_, i) => [
      bareClaim(`c${i}`, ME, [{ receiptId: "r", date: "2026-10-01", amount: 5000, merchant: "Costco" }]),
      memberDoc(`c${i}`, "r", "2026-10-01", 5000, "costco", ME, t0 + i * 1000),
    ]).flat();
    await writeAll(items);
    let res = await check([card("k1")]);
    expect(res.results[0]).toMatchObject({ status: "checked", partial: false, more: 15 });
    // Newest registration first.
    expect(res.results[0].matches.map((m) => m.claimNo)).toEqual(["2026-c19", "2026-c18", "2026-c17", "2026-c16", "2026-c15"]);

    await writeAll([
      bareClaim("c20", ME, [{ receiptId: "r", date: "2026-10-01", amount: 5000, merchant: "Costco" }]),
      memberDoc("c20", "r", "2026-10-01", 5000, "costco", ME, t0 - 1000),
    ]);
    res = await check([card("k1")]);
    expect(res.results[0]).toMatchObject({ status: "checked", partial: true, more: null });
    expect(res.results[0].matches).toHaveLength(5);
  });

  it("a key is queried once for several cards; the budget is checked before each query (unchecked after)", async () => {
    // 12 keys x 21 members (all own, strong): each key costs 21 member reads, the first one 5 claim reads too.
    const claims = Array.from({ length: 21 }, (_, j) =>
      bareClaim(`b${j}`, ME, Array.from({ length: 12 }, (_, k) => ({ receiptId: `r${k}`, date: "2026-10-01", amount: 1000 + k, merchant: "Costco" }))),
    );
    const members = Array.from({ length: 12 }, (_, k) =>
      Array.from({ length: 21 }, (_, j) => memberDoc(`b${j}`, `r${k}`, "2026-10-01", 1000 + k, "costco", ME, Date.UTC(2026, 9, 1) + j * 1000)),
    ).flat();
    await writeAll([...claims, ...members]);

    const queries: string[] = [];
    const spy: OwnReader = {
      query: (q) => {
        queries.push(JSON.stringify((q as any)._queryOptions?.parentPath?.segments ?? []));
        return plainReader.query(q);
      },
      getAll: plainReader.getAll,
    };
    const cards = Array.from({ length: 12 }, (_, k) => ({ cardId: `k${k}`, metaKey: metaKeyOf("2026-10-01", 1000 + k), merchantKey: "costco" }));
    cards.push({ cardId: "dup0", metaKey: metaKeyOf("2026-10-01", 1000), merchantKey: "costco" });
    const out = await findOwnMatches(spy, { emailKey: ME, cards, onQueryError: "unchecked" });
    // 250 - 5 claim reads - 11 x 21 = 14 < 21: the 12th key is not queried.
    expect(queries).toHaveLength(11);
    expect(out.used.members + out.used.claims).toBeLessThanOrEqual(OWN_DUP.budget);
    expect(out.results.get("k10")).toMatchObject({ status: "checked", partial: true });
    expect(out.results.get("k11")).toMatchObject({ status: "unchecked", total: null });
    // The second card of key 0 was answered by the same query.
    expect(out.results.get("dup0")?.matches.map((m) => m.claimId)).toEqual(out.results.get("k0")?.matches.map((m) => m.claimId));

    // Through the callable the unchecked card is reported as such.
    const res = await check(Array.from({ length: 12 }, (_, k) => card(`k${k}`, { receiptAmount: ((1000 + k) / 100).toFixed(2) })));
    expect(res.results.find((x) => x.cardId === "k11")).toMatchObject({ status: "unchecked", matches: [] });
  });

  it("at most 50 distinct claim documents per call; later cards are partial", async () => {
    // 20 keys, each with 5 own members from 5 distinct claims => 100 claims wanted.
    const items: { ref: FirebaseFirestore.DocumentReference; data: object }[] = [];
    for (let k = 0; k < 20; k++) {
      for (let j = 0; j < 5; j++) {
        const id = `d${k}_${j}`;
        items.push(bareClaim(id, ME, [{ receiptId: "r", date: "2026-10-02", amount: 2000 + k, merchant: "Costco" }]));
        items.push(memberDoc(id, "r", "2026-10-02", 2000 + k, "costco", ME, Date.UTC(2026, 9, 2) + j));
      }
    }
    await writeAll(items);
    const cards = Array.from({ length: 20 }, (_, k) => ({ cardId: `k${k}`, metaKey: metaKeyOf("2026-10-02", 2000 + k), merchantKey: "costco" }));
    const out = await findOwnMatches(plainReader, { emailKey: ME, cards, onQueryError: "unchecked" });
    expect(out.used.claims).toBe(50);
    expect(out.results.get("k9")).toMatchObject({ partial: false, total: 5 });
    expect(out.results.get("k10")).toMatchObject({ status: "checked", partial: true, total: null, matches: [] });
  });

  it("a failing query marks only its cards unchecked (drafting); submit mode rethrows", async () => {
    const failing: OwnReader = { query: () => Promise.reject(new Error("index missing")), getAll: plainReader.getAll };
    const cards = [{ cardId: "k", metaKey: metaKeyOf("2026-10-01", 5000), merchantKey: "costco" }];
    const out = await findOwnMatches(failing, { emailKey: ME, cards, onQueryError: "unchecked" });
    expect(out.results.get("k")).toMatchObject({ status: "unchecked" });
    await expect(findOwnMatches(failing, { emailKey: ME, cards, onQueryError: "throw" })).rejects.toThrow("index missing");
  });
});

describe("members carry claimantEmailKey (reserve.ts)", () => {
  it("submit, resubmit and restore write the claim's key; the summary is unchanged in shape", async () => {
    await ownClaim("e1", "Key@Example.com".toLowerCase(), [r("r1", "Costco")]);
    const id = memberIdOf("e1", "r1");
    const key = metaKeyOf("2026-10-01", 5000);
    expect((await db.doc(`receiptMetaKeys/${key}/members/${id}`).get()).get("claimantEmailKey")).toBe("key@example.com");

    // restore without an explicit key reads it from the claim document.
    await release("e1");
    await db.doc("claims/e1").update({ status: "dept_review" });
    const res = await reserve("e1", [{ ...r("r1", "Costco"), files: [{ fileId: "f_new" }] }], "restore");
    expect(res.ok).toBe(true);
    const m = (await db.doc(`receiptMetaKeys/${key}/members/${id}`).get()).data()!;
    expect(m).toMatchObject({ status: "active", claimantEmailKey: "key@example.com" });
    expect((await summary(key)).activeCount).toBe(1);
  });
});
