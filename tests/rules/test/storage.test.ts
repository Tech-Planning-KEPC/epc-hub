// Storage rules: upload slots (design.md 10.3) and no other client access.
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { assertFails, assertSucceeds, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { makeEnv, anonTokenOpts, staffTokenOpts } from "./env";

let env: RulesTestEnvironment;
const bucket = () => `gs://${process.env.FIREBASE_STORAGE_BUCKET}`;
const MB = 1024 * 1024;

beforeAll(async () => {
  env = await makeEnv();
});
afterAll(async () => {
  await env?.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    // env.clearStorage() only removes top-level objects; delete nested ones too.
    type Ref = ReturnType<ReturnType<typeof ctx.storage>["ref"]>;
    const wipe = async (ref: Ref): Promise<void> => {
      const { items, prefixes } = await ref.listAll();
      await Promise.all([...items.map((i) => i.delete()), ...prefixes.map(wipe)]);
    };
    await wipe(ctx.storage(bucket()).ref());

    const db = ctx.firestore();
    const slot = (draftId: string, uid: string, extra: object = {}) => ({
      uid, draftId, maxBytes: 1 * MB, allowedTypes: ["image/jpeg", "application/pdf"],
      expiresAt: new Date(Date.now() + 2 * 3600 * 1000), status: "open", ...extra,
    });
    const draft = (uid: string, extra: object = {}) => ({
      uid, kind: "new", status: "open", expiresAt: new Date(Date.now() + 48 * 3600 * 1000), ...extra,
    });
    await db.doc("drafts/d1").set(draft("anonA"));
    await db.doc("drafts/d2").set(draft("anonA"));
    // Parent-draft cases (6.9.8): each has an otherwise valid slot s1.
    await db.doc("drafts/dCleaning").set(draft("anonA", { status: "cleaning" }));
    await db.doc("drafts/dSubmitted").set(draft("anonA", { status: "submitted" }));
    await db.doc("drafts/dVoid").set(draft("anonA", { status: "void" }));
    await db.doc("drafts/dExpired").set(draft("anonA", { expiresAt: new Date(Date.now() - 1000) }));
    await db.doc("drafts/dOtherOwner").set(draft("anonB"));
    for (const id of ["dCleaning", "dSubmitted", "dVoid", "dExpired", "dOtherOwner", "dMissing"]) {
      await db.doc(`drafts/${id}/slots/s1`).set(slot(id, "anonA"));
    }
    await db.doc("drafts/d1/slots/s1").set(slot("d1", "anonA"));
    await db.doc("drafts/d1/slots/s2").set(slot("d1", "anonA"));
    await db.doc("drafts/d1/slots/expired").set(slot("d1", "anonA", { expiresAt: new Date(Date.now() - 1000) }));
    await db.doc("drafts/d1/slots/used").set(slot("d1", "anonA", { status: "used" }));
    await db.doc("drafts/d1/slots/otherUid").set(slot("d1", "anonB"));
    await db.doc("drafts/d2/slots/wrongDraft").set(slot("d1", "anonA")); // draftId field mismatch
    await db.doc("authAccounts/fin").set({ accountId: "finance", accountType: "finance", scopeCode: null, status: "active" });
    await ctx.storage(bucket()).ref("claims/c1/f1.jpg").put(new Uint8Array([1, 2, 3]), { contentType: "image/jpeg" });
    await ctx.storage(bucket()).ref("thumbnails/c1/f1.jpg").put(new Uint8Array([1, 2, 3]), { contentType: "image/jpeg" });
  });
});

const anonStorage = (uid = "anonA") => env.authenticatedContext(uid, anonTokenOpts()).storage(bucket());
const bytes = (n: number) => new Uint8Array(n);
function put(st: ReturnType<typeof anonStorage>, path: string, n = 1000, contentType = "image/jpeg") {
  return Promise.resolve(st.ref(path).put(bytes(n), { contentType }));
}

describe("upload slots", () => {
  it("anonymous owner can create within size/type/expiry", async () => {
    await assertSucceeds(put(anonStorage(), "uploads/anonA/d1/s1"));
    await assertSucceeds(put(anonStorage(), "uploads/anonA/d1/s2", 1 * MB, "application/pdf"));
  });

  it("no overwrite, no read, no delete", async () => {
    await assertSucceeds(put(anonStorage(), "uploads/anonA/d1/s1"));
    await assertFails(put(anonStorage(), "uploads/anonA/d1/s1"));
    await assertFails(anonStorage().ref("uploads/anonA/d1/s1").getDownloadURL());
    await assertFails(anonStorage().ref("uploads/anonA/d1/s1").getMetadata());
    await assertFails(anonStorage().ref("uploads/anonA/d1/s1").delete());
    await assertFails(anonStorage().ref("uploads/anonA/d1").listAll());
  });

  it("size and type must fit the slot", async () => {
    await assertFails(put(anonStorage(), "uploads/anonA/d1/s1", 1 * MB + 1));
    await assertFails(put(anonStorage(), "uploads/anonA/d1/s1", 0));
    await assertFails(put(anonStorage(), "uploads/anonA/d1/s1", 1000, "image/png"));
    await assertFails(put(anonStorage(), "uploads/anonA/d1/s1", 1000, "text/html"));
  });

  it("slot must exist, be open, unexpired, for this uid and draft", async () => {
    await assertFails(put(anonStorage(), "uploads/anonA/d1/missing"));
    await assertFails(put(anonStorage(), "uploads/anonA/d1/expired"));
    await assertFails(put(anonStorage(), "uploads/anonA/d1/used"));
    await assertFails(put(anonStorage(), "uploads/anonA/d1/otherUid"));
    await assertFails(put(anonStorage(), "uploads/anonA/d2/wrongDraft"));
    // Another anonymous user cannot use anonA's path or slot.
    await assertFails(put(anonStorage("anonB"), "uploads/anonA/d1/s1"));
    await assertFails(put(anonStorage("anonB"), "uploads/anonB/d1/s1"));
  });

  it("parent draft must exist, be open, unexpired, and owned by the uploader (6.9.8)", async () => {
    for (const id of ["dCleaning", "dSubmitted", "dVoid", "dExpired", "dOtherOwner", "dMissing"]) {
      await assertFails(put(anonStorage(), `uploads/anonA/${id}/s1`));
    }
    await assertSucceeds(put(anonStorage(), "uploads/anonA/d1/s1"));
  });

  it("a draft switched to cleaning refuses further uploads into still-open slots", async () => {
    await assertSucceeds(put(anonStorage(), "uploads/anonA/d1/s1"));
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc("drafts/d1").update({ status: "cleaning" });
    });
    await assertFails(put(anonStorage(), "uploads/anonA/d1/s2"));
  });

  it("only anonymous sessions may upload", async () => {
    const pw = env.authenticatedContext("anonA", staffTokenOpts("anonA")).storage(bucket());
    await assertFails(put(pw, "uploads/anonA/d1/s1"));
    await assertFails(put(env.unauthenticatedContext().storage(bucket()), "uploads/anonA/d1/s1"));
  });
});

describe("everything else", () => {
  it("archived receipts and thumbnails: no client access, even for finance", async () => {
    const fin = env.authenticatedContext("fin", staffTokenOpts("fin")).storage(bucket());
    for (const st of [fin, anonStorage()]) {
      await assertFails(st.ref("claims/c1/f1.jpg").getDownloadURL());
      await assertFails(st.ref("thumbnails/c1/f1.jpg").getMetadata());
      await assertFails(Promise.resolve(st.ref("claims/c1/f2.jpg").put(bytes(10), { contentType: "image/jpeg" })));
      await assertFails(st.ref("claims/c1/f1.jpg").delete());
    }
    await assertFails(put(anonStorage(), "anonA/d1/s1"));
    await assertFails(put(anonStorage(), "uploads/anonA/d1/s1/extra"));
  });
});
