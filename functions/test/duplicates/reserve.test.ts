// Design 6.8 ①/② reservations: same file, same info (merchant / [상호 없음] both ways), normalization,
// in-claim rules, exceptions, concurrency, cancel/resubmit/restore net change, version, overflow boundaries.
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/lib/firebase";
import { resetEmulators } from "../helpers";
import { merchantCountKey } from "../../src/duplicates/keys";
import { normalizeMerchant } from "../../src/shared/merchant";
import { prepareReservations } from "../../src/duplicates/reserve";
import { release, reserve, summary, toReservation, type R } from "./fixtures";

const D = "2026-11-15";
const K = `${D}_12000`;
const rc = (id: string, merchant: string | null, files: string[], extra: Partial<R> = {}): R => ({
  receiptId: id,
  date: D,
  amount: 12000,
  merchant,
  files: files.map((f) => ({ fileId: f, sha: `sha-${f}` })),
  ...extra,
});
const kinds = (r: { conflicts: { receiptId: string; kind: string }[] }) => r.conflicts.map((c) => `${c.receiptId}:${c.kind}`).sort();

describe("merchant normalization (narrow)", () => {
  it("strips corporate forms and store numbers only", () => {
    expect(normalizeMerchant("  Costco   #123 ")).toBe("costco");
    expect(normalizeMerchant("COSTCO INC.")).toBe("costco");
    expect(normalizeMerchant("Target Store 45")).toBe("target");
    expect(normalizeMerchant("H Mart No. 7")).toBe("h mart");
    expect(normalizeMerchant("Costco Wholesale")).toBe("costco wholesale");
    expect(normalizeMerchant("  ")).toBeNull();
  });
});

describe("prepareReservations", () => {
  beforeEach(resetEmulators);

  it("① same file in another claim is rejected without exception; ② same info rejected; different merchant passes", async () => {
    expect((await reserve("A", [rc("r1", "Costco #12", ["f1"])])).ok).toBe(true);
    // same file, different info, even with exception
    const b = await reserve("B", [rc("r1", "Safeway", ["f1"], { date: "2026-10-01", exception: "다른 거래입니다 확실해요" })]);
    expect(kinds(b)).toEqual(["r1:same_file"]);
    // same info (normalized) -> same_info
    expect(kinds(await reserve("C", [rc("r1", "COSTCO INC", ["f2"])]))).toEqual(["r1:same_info"]);
    // WHOLESALE is part of the name -> not ② (alias candidate only)
    expect((await reserve("D", [rc("r1", "Costco Wholesale", ["f3"])])).ok).toBe(true);
    const s = await summary(K);
    expect(s.activeCount).toBe(2);
    expect(s.merchantCounts[merchantCountKey("costco")]).toBe(1);
    expect(Object.keys(s.merchantCounts).every((k) => k === "none" || /^m_[0-9a-f]{16}$/.test(k))).toBe(true);
  });

  it("[상호 없음] matches any merchant in both directions", async () => {
    await reserve("A", [rc("r1", "Costco", ["f1"])]);
    expect(kinds(await reserve("B", [rc("r1", null, ["f2"])]))).toEqual(["r1:same_info"]);
    await resetEmulators();
    await reserve("A", [rc("r1", null, ["f1"])]);
    expect(kinds(await reserve("B", [rc("r1", "Anything", ["f2"])]))).toEqual(["r1:same_info"]);
    // different amount -> fine
    expect((await reserve("C", [rc("r1", "Anything", ["f3"], { amount: 12001 })])).ok).toBe(true);
  });

  it("exception request passes and registers an exception member; warnings carry no other-claim info", async () => {
    await reserve("A", [rc("r1", "Costco", ["f1"])]);
    const b = await reserve("B", [rc("r1", null, ["f2"], { exception: "같은 날 두 번 결제했습니다" })]);
    expect(b.ok).toBe(true);
    expect(b.warnings.map((w) => w.kind).sort()).toEqual(["no_merchant", "override"]);
    expect(JSON.stringify(b.warnings)).not.toContain("A");
    const m = (await db.doc(`receiptMetaKeys/${K}/members/B_r1`).get()).data()!;
    expect(m).toMatchObject({ status: "active", exception: true, merchantNorm: "NONE", merchantKey: "none" });
    expect((await summary(K)).activeCount).toBe(2);
  });

  it("in-claim: same file always rejected; same info needs a reason on every such card", async () => {
    expect(kinds(await reserve("A", [rc("r1", "X", ["f1"]), rc("r2", "Y", ["f1"], { date: "2026-01-01" })]))).toEqual([
      "r1:same_file_in_claim",
      "r2:same_file_in_claim",
    ]);
    expect(kinds(await reserve("A", [rc("r1", "Costco", ["f1"]), rc("r2", null, ["f2"], { exception: "두 번 결제했습니다 정말로" })]))).toEqual([
      "r1:same_info_in_claim",
    ]);
    const ok = await reserve("A", [
      rc("r1", "Costco", ["f1"], { exception: "두 번 결제했습니다 정말로" }),
      rc("r2", "Costco", ["f2"], { exception: "두 번 결제했습니다 정말로" }),
    ]);
    expect(ok.ok).toBe(true);
    const s = await summary(K);
    expect(s.activeCount).toBe(2);
    expect(s.merchantCounts[merchantCountKey("costco")]).toBe(2);
    expect(s.version).toBe(1); // one write for the combined increase
  });

  it("concurrent submits with the same file: exactly one succeeds", async () => {
    const run = (id: string, f: string, m: string) =>
      db.runTransaction(async (tx) => {
        const p = await prepareReservations(tx, { claimId: id, round: 1, receipts: [toReservation(rc("r1", m, [f], { date: "2026-02-0" + id.length }))], mode: "submit" });
        if (p.ok) p.commit(tx);
        return p.ok;
      });
    const res = await Promise.all([run("A", "same", "x"), run("BB", "same", "y")]);
    expect(res.filter(Boolean)).toHaveLength(1);
    // two exception requests on the same info both register
    const both = await Promise.all(
      ["C", "DD"].map((id) =>
        db.runTransaction(async (tx) => {
          const p = await prepareReservations(tx, { claimId: id, round: 1, receipts: [toReservation(rc("r1", "Costco", [`f${id}`], { exception: "다른 거래입니다 확실해요" }))], mode: "submit" });
          if (p.ok) p.commit(tx);
          return p.ok;
        }),
      ),
    );
    expect(both).toEqual([true, true]);
    expect((await summary(K)).activeCount).toBe(2);
    // and two plain same-info submits: one wins
    const plain = await Promise.all(
      ["E", "FF"].map((id) =>
        db.runTransaction(async (tx) => {
          const p = await prepareReservations(tx, { claimId: id, round: 1, receipts: [toReservation(rc("r1", "Trader Joes", [`f${id}`], { amount: 500 }))], mode: "submit" });
          if (p.ok) p.commit(tx);
          return p.ok;
        }),
      ),
    );
    expect(plain.filter(Boolean)).toHaveLength(1);
  });

  it("cancel releases only own records; remaining members keep state; version bumps; zero keys removed", async () => {
    await reserve("A", [rc("r1", "Costco", ["f1"])]);
    await reserve("B", [rc("r1", null, ["f2"], { exception: "같은 날 두 번 결제했습니다" })]);
    const v0 = (await summary(K)).version;
    await release("A");
    const s = await summary(K);
    expect(s.activeCount).toBe(1);
    expect(s.merchantCounts).toEqual({ none: 1 });
    expect(s.version).toBe(v0 + 1);
    expect((await db.doc(`receiptMetaKeys/${K}/members/A_r1`).get()).data()!.status).toBe("released");
    expect((await db.doc(`receiptMetaKeys/${K}/members/B_r1`).get()).data()!.status).toBe("active");
    expect((await db.doc("receiptFileHashes/sha-f1").get()).data()!.status).toBe("released");
    // a sync job is queued for fingerprint members
    expect((await db.collection("scanJobs").where("claimId", "==", "A").get()).size).toBe(1);
    // file and info now free for others (B is [상호 없음] though -> C with merchant still hits B)
    expect(kinds(await reserve("C", [rc("r1", "Costco", ["f1"])]))).toEqual(["r1:same_info"]);
    expect((await reserve("C", [rc("r1", "Costco", ["f1"], { amount: 999 })])).ok).toBe(true);
    // release twice is a no-op
    await release("A");
    expect((await summary(K)).activeCount).toBe(1);
  });

  it("resubmit: own records excluded, removed receipts released, edited values re-registered, version bumps", async () => {
    await reserve("A", [rc("r1", "Costco", ["f1"]), rc("r2", "Safeway", ["f2"], { amount: 3000 })]);
    const v0 = (await summary(K)).version;
    // keep r1 unchanged (own member must not conflict), drop r2, add r3 with r2's old file and new date
    const res = await reserve("A", [rc("r1", "Costco", ["f1"]), rc("r3", "Safeway", ["f2"], { amount: 3000, date: "2026-11-16" })], "resubmit", 2);
    expect(res.ok).toBe(true);
    expect((await summary(K)).version).toBe(v0 + 1); // evidence/round of the kept member changed
    expect((await summary(K)).activeCount).toBe(1);
    expect((await db.doc(`receiptMetaKeys/${D}_3000/members/A_r2`).get()).data()!.status).toBe("released");
    expect((await summary(`${D}_3000`)).activeCount).toBe(0);
    expect((await summary(`${D}_3000`)).merchantCounts).toEqual({});
    expect((await db.doc(`receiptMetaKeys/2026-11-16_3000/members/A_r3`).get()).data()!).toMatchObject({ status: "active", round: 2 });
    expect((await db.doc("receiptFileHashes/sha-f2").get()).data()!).toMatchObject({ claimId: "A", receiptId: "r3", status: "active" });
    // another claim resubmitting changes the version others confirmed against
    await reserve("B", [rc("r1", "Costco", ["fb"], { exception: "다른 거래입니다 확실해요" })]);
    const vb = (await summary(K)).version;
    const again = await reserve("B", [rc("r1", "Costco", ["fb"], { exception: "다른 거래입니다 확실해요" })], "resubmit", 2);
    expect(again.ok).toBe(true);
    expect((await summary(K)).version).toBe(vb + 1);
    expect((await summary(K)).activeCount).toBe(2);
    // A re-registering is checked again against B's (exception) member: own records only are excluded.
    expect(kinds(await reserve("A", [rc("r1", "Costco", ["f1"])], "resubmit", 3))).toEqual(["r1:same_info"]);
  });

  it("restore re-registers, and is refused when another claim took the file or info meanwhile", async () => {
    await reserve("A", [rc("r1", "Costco", ["f1"])]);
    await release("A");
    expect((await reserve("A", [rc("r1", "Costco", ["f1"])], "restore")).ok).toBe(true);
    expect((await summary(K)).activeCount).toBe(1);
    await release("A");
    await reserve("B", [rc("r1", "Other", ["f1"], { amount: 1 })]);
    expect(kinds(await reserve("A", [rc("r1", "Costco", ["f1"])], "restore"))).toEqual(["r1:same_file"]);
    await reserve("C", [rc("r1", null, ["f9"])]);
    expect(kinds(await reserve("A", [rc("r1", "Costco", ["f1"])], "restore")).sort()).toEqual(["r1:same_file", "r1:same_info"]);
  });
});

describe("merchantCounts overflow (199/200/201 keys)", () => {
  beforeEach(resetEmulators);

  async function seedKeys(n: number) {
    // n distinct merchants on the same date_amount, each from its own claim.
    const counts: Record<string, number> = {};
    const batch = db.batch();
    for (let i = 0; i < n; i++) {
      const m = `shop ${i}`;
      counts[merchantCountKey(m)] = 1;
      batch.set(db.doc(`receiptMetaKeys/${K}/members/S${i}_r1`), {
        kind: "meta", claimId: `S${i}`, receiptId: "r1", receiptDate: D, amountCents: 12000,
        merchantNorm: m, merchantKey: merchantCountKey(m), status: "active", exception: false, round: 1, fileIds: [],
      });
    }
    batch.set(db.doc(`receiptMetaKeys/${K}`), { activeCount: n, merchantCounts: counts, version: n, overflow: false });
    await batch.commit();
  }

  it("stays a map up to 200 keys and overflows at 201 with identical judgements", async () => {
    await seedKeys(199);
    expect((await reserve("N200", [rc("r1", "new 200", ["a"])])).ok).toBe(true);
    let s = await summary(K);
    expect(s.overflow).toBe(false);
    expect(Object.keys(s.merchantCounts)).toHaveLength(200);
    const judge = async () => ({
      same: kinds(await reserve("Q", [rc("r1", "shop 5", ["q1"])])),
      none: kinds(await reserve("Q", [rc("r1", null, ["q2"])])),
    });
    const before = await judge();
    expect(before).toEqual({ same: ["r1:same_info"], none: ["r1:same_info"] });

    expect((await reserve("N201", [rc("r1", "new 201", ["b"])])).ok).toBe(true);
    s = await summary(K);
    expect(s.overflow).toBe(true);
    expect(s.merchantCounts).toEqual({});
    expect(s.activeCount).toBe(201);
    expect(await judge()).toEqual(before);
    // new merchant still passes when no [상호 없음] member exists
    expect((await reserve("N202", [rc("r1", "new 202", ["c"])])).ok).toBe(true);
    expect((await summary(K)).activeCount).toBe(202);
    // a [상호 없음] member makes every merchant conflict, but own members are excluded on resubmit
    expect((await reserve("Z", [rc("r1", null, ["z"], { exception: "다른 거래입니다 확실해요" })])).ok).toBe(true);
    expect(kinds(await reserve("N203", [rc("r1", "new 203", ["d"])]))).toEqual(["r1:same_info"]);
    expect((await reserve("N202", [rc("r1", "new 202", ["c"])], "resubmit", 2)).conflicts).toEqual([{ receiptId: "r1", kind: "same_info" }]);
    await release("Z");
    expect((await reserve("N202", [rc("r1", "new 202", ["c"])], "resubmit", 2)).ok).toBe(true);
    const sum = await summary(K);
    expect(sum.activeCount).toBe(202);
    expect(sum.overflow).toBe(true);
  });
});
