import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/lib/firebase";
import { expandEvent, jobIdFor } from "../../src/mail/expand";
import { reexpandNoRecipientEvents } from "../../src/mail/contract";
import { addVerifiedNotifyEmail, resetEmulators, seedActiveAccount } from "../helpers";
import { addEvent, seedClaim, seedSettings } from "./setup";

const jobs = async (eventId: string) =>
  (await db.collection("mailJobs").where("eventId", "==", eventId).get()).docs.map((d) => ({ id: d.id, ...d.data() }) as any);

describe("mail event expansion (7.2 step 2, 7.3)", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedSettings();
  });

  it("makes one job per normalized verified address with deterministic ids, idempotently", async () => {
    await seedActiveAccount("new-life-evangelism", "dept", "10.1");
    await addVerifiedNotifyEmail("new-life-evangelism", "hong@example.com");
    await addVerifiedNotifyEmail("new-life-evangelism", "Hong.Two@Example.com ");
    await db.collection("users/new-life-evangelism/notifyEmails").add({ email: "pending@example.com", status: "pending" });
    const id = await addEvent({ type: "notify_test", to: [{ kind: "account", accountId: "new-life-evangelism", holderRound: 1 }] });

    const first = await expandEvent(id);
    expect(first.status).toBe("expanded");
    // A second expansion (trigger + worker) adds nothing.
    await db.doc(`mailEvents/${id}`).update({ status: "pending" });
    await expandEvent(id);
    const list = await jobs(id);
    expect(list.map((j: any) => j.id).sort()).toEqual([jobIdFor(id, "hong.two@example.com"), jobIdFor(id, "hong@example.com")].sort());
    expect(list.every((j: any) => j.status === "queued" && j.source.accountId === "new-life-evangelism")).toBe(true);
  });

  it("marks no_recipient when the account is not active or the holder round changed", async () => {
    await seedActiveAccount("a1", "dept", "10.1");
    await addVerifiedNotifyEmail("a1", "a1@example.com");
    const stale = await addEvent({ type: "notify_test", to: [{ kind: "account", accountId: "a1", holderRound: 0 }] });
    expect((await expandEvent(stale)).status).toBe("no_recipient");
    await db.doc("users/a1").update({ status: "resetting" });
    const inactive = await addEvent({ type: "notify_test", to: [{ kind: "account", accountId: "a1", holderRound: 1 }] });
    expect((await expandEvent(inactive)).status).toBe("no_recipient");
    expect((await db.doc(`mailEvents/${inactive}`).get()).get("noRecipientAccountIds")).toEqual(["a1"]);
  });

  it("finance role: all active finance accounts, duplicates merged", async () => {
    await seedActiveAccount("finance", "finance", null);
    await seedActiveAccount("finance-2", "finance", null);
    await seedActiveAccount("finance-3", "finance", null);
    await db.doc("users/finance-3").update({ status: "disabled" });
    await addVerifiedNotifyEmail("finance", "money@example.com");
    await addVerifiedNotifyEmail("finance-2", "money@example.com");
    await addVerifiedNotifyEmail("finance-2", "f2@example.com");
    await addVerifiedNotifyEmail("finance-3", "f3@example.com");
    const id = await addEvent({ type: "finance_review_request", to: [{ kind: "role", role: "finance" }] });
    await expandEvent(id);
    expect((await jobs(id)).map((j: any) => j.address).sort()).toEqual(["f2@example.com", "money@example.com"]);
  });

  it("admins from settings/admins, ops from settings/app, and fallback to ops when admins have no address", async () => {
    await seedActiveAccount("admin", "admin", null);
    await seedActiveAccount("admin-2", "admin", null);
    await db.doc("settings/admins").set({ accountIds: ["admin", "admin-2"] });
    await addVerifiedNotifyEmail("admin", "boss@example.com");
    const id = await addEvent({ type: "job_failed", to: [{ kind: "admins" }, { kind: "ops" }] });
    await expandEvent(id);
    expect((await jobs(id)).map((j: any) => j.address).sort()).toEqual(["boss@example.com", "ops@kepc.org"]);

    await db.doc("users/admin").update({ status: "disabled" });
    const fb = await addEvent({ type: "registration_completed", to: [{ kind: "admins" }] });
    expect((await expandEvent(fb)).status).toBe("expanded");
    expect((await jobs(fb)).map((j: any) => j.address)).toEqual(["ops@kepc.org"]);
    expect((await db.doc(`mailEvents/${fb}`).get()).get("usedFallback")).toBe(true);
  });

  it("an address in both to and cc gets one `to` job; cc ignores holder round (Q21) and records missing cc", async () => {
    await seedActiveAccount("dept-a", "dept", "10.1");
    await seedActiveAccount("chair-a", "chair", "10");
    await seedActiveAccount("chair-b", "chair", "20");
    await addVerifiedNotifyEmail("dept-a", "claimant@example.com");
    await addVerifiedNotifyEmail("chair-a", "chair@example.com");
    await db.doc("users/chair-a").update({ holderRound: 3 }); // reset since approval: the new holder gets the cc
    const id = await addEvent({
      type: "claim_rejected",
      to: [{ kind: "claimant", email: "Claimant@Example.com" }],
      cc: [
        { kind: "account", accountId: "dept-a", holderRound: 1 },
        { kind: "account", accountId: "chair-a", holderRound: 1 },
        { kind: "account", accountId: "chair-b", holderRound: 1 },
      ],
    });
    await expandEvent(id);
    const list = await jobs(id);
    expect(list.map((j: any) => [j.address, j.role]).sort()).toEqual([
      ["chair@example.com", "cc"],
      ["claimant@example.com", "to"],
    ]);
    expect((await db.doc(`mailEvents/${id}`).get()).get("missingCcAccountIds")).toEqual(["chair-b"]);
  });

  it("reexpandNoRecipientEvents only re-expands approval requests still assigned to the account", async () => {
    await seedActiveAccount("new-life-evangelism", "dept", "10.1");
    await seedClaim("c1");
    await seedClaim("c2", { assignee: { stage: "dept", accountId: "someone-else", role: null, via: "reassign", redirectedFrom: null } });
    const to = [{ kind: "account" as const, accountId: "new-life-evangelism", holderRound: 1 }];
    const data = { claimNo: "2026-0042", stage: "dept", round: 1 };
    const e1 = await addEvent({ type: "approval_request", claimId: "c1", to, data });
    const e2 = await addEvent({ type: "approval_request", claimId: "c2", to, data });
    const e3 = await addEvent({ type: "notify_test", to });
    for (const e of [e1, e2, e3]) expect((await expandEvent(e)).status).toBe("no_recipient");

    await addVerifiedNotifyEmail("new-life-evangelism", "leader@example.com");
    await reexpandNoRecipientEvents("new-life-evangelism");
    await reexpandNoRecipientEvents("new-life-evangelism"); // repeat-safe
    expect((await db.doc(`mailEvents/${e1}`).get()).get("status")).toBe("expanded");
    expect((await db.doc(`mailEvents/${e2}`).get()).get("status")).toBe("no_recipient");
    expect((await db.doc(`mailEvents/${e3}`).get()).get("status")).toBe("no_recipient");
    expect((await jobs(e1)).map((j: any) => j.address)).toEqual(["leader@example.com"]);
  });
});
