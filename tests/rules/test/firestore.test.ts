// Firestore read rules per design.md 10.2, session checks per 10.1.3, write denial per 10.1.1.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertFails, assertSucceeds, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { makeEnv, nowSec, staffTokenOpts, anonTokenOpts, type StaffTokenOpts } from "./env";

let env: RulesTestEnvironment;

// login uid -> authAccounts doc
const LOGINS = {
  fin: { accountId: "finance", accountType: "finance", scopeCode: null, status: "active" },
  admin: { accountId: "admin", accountType: "admin", scopeCode: null, status: "active" },
  chair: { accountId: "evangelism-chair", accountType: "chair", scopeCode: "10", status: "active" },
  chair20: { accountId: "education-chair", accountType: "chair", scopeCode: "20", status: "active" },
  dept: { accountId: "new-life-evangelism", accountType: "dept", scopeCode: "10.1", status: "active" },
  dept2: { accountId: "sunday-school", accountType: "dept", scopeCode: "20.1", status: "active" },
  retired: { accountId: "new-life-evangelism", accountType: "dept", scopeCode: "10.1", status: "retired" },
  abandoned: { accountId: "new-life-evangelism", accountType: "dept", scopeCode: "10.1", status: "abandoned" },
  enrolling: { accountId: "admin", accountType: "admin", scopeCode: null, status: "enrolling" },
  adminOff: { accountId: "admin", accountType: "admin", scopeCode: null, status: "active", mfa: "off" },
  retiredFin: { accountId: "finance", accountType: "finance", scopeCode: null, status: "retired" },
  // 9.14.2 / 9.14.10 A: admin-set password not yet changed.
  deptMust: { accountId: "new-life-evangelism", accountType: "dept", scopeCode: "10.1", status: "active", origin: "admin_set", mustChange: true },
  finMust: { accountId: "finance", accountType: "finance", scopeCode: null, status: "active", origin: "admin_set", mustChange: true },
  deptChanged: { accountId: "new-life-evangelism", accountType: "dept", scopeCode: "10.1", status: "active", origin: "self_change", mustChange: false },
} as const;
type Login = keyof typeof LOGINS;

const SIGNATURE_PATHS = [
  "claims/c1/approvalProofs/1_0_dept", "settings/signature", "signatureOperations/o1",
  "signatureQuotas/q1", "holderRevocations/new-life-evangelism_1", "signatureDeletions/d1",
  "signatureRestoreBlocks/d1", "users/new-life-evangelism/holders/1/signatureLibrary/s1",
  "users/new-life-evangelism/holders/1/signatureCounts/current", "users/new-life-evangelism/holders/1/signatureConsents/current",
];

const ts = (sec: number) => new Date(sec * 1000);

beforeAll(async () => {
  env = await makeEnv();
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const w = (p: string, d: object) => db.doc(p).set(d);
    for (const [uid, a] of Object.entries(LOGINS)) await w(`authAccounts/${uid}`, { ...a, createdFor: "registration" });

    await w("committees/10", { code: "10", name: "전도위원회", chairId: "evangelism-chair", active: true });
    await w("committees/20", { code: "20", name: "교육위원회", chairId: "education-chair", active: true });
    await w("departments/10.1", { code: "10.1", committeeCode: "10", name: "새생명전도부" });
    await w("departments/20.1", { code: "20.1", committeeCode: "20", name: "주일학교" });
    await w("itemCodes/10.102", { code: "10.102", departmentCode: "10.1", committeeCode: "10", active: true, claimable: true });
    await w("itemCodes/20.101", { code: "20.101", departmentCode: "20.1", committeeCode: "20", active: true, claimable: true });

    const sub = ts(nowSec());
    // c1: dept is assignee and viewer; chair is viewer.
    await w("claims/c1", {
      status: "dept_review", submittedAt: sub,
      currentAssigneeIds: ["new-life-evangelism"], viewerIds: ["new-life-evangelism", "evangelism-chair"],
    });
    // c2: other committee, in finance review.
    await w("claims/c2", { status: "finance_review", submittedAt: sub, currentAssigneeIds: [], viewerIds: ["sunday-school", "education-chair"] });
    // c3: assignee only (rules must not rely on assignee ⊆ viewers, 10.2).
    await w("claims/c3", { status: "dept_review", submittedAt: sub, currentAssigneeIds: ["new-life-evangelism"], viewerIds: [] });
    // c4: resubmitted into another department; round 1 was ours, round 2 is not.
    await w("claims/c4", { status: "dept_review", submittedAt: sub, round: 2, currentAssigneeIds: ["sunday-school"], viewerIds: ["sunday-school", "education-chair"] });
    await w("claims/c4/rounds/1", { round: 1, viewerIds: ["new-life-evangelism", "evangelism-chair"] });
    await w("claims/c4/rounds/2", { round: 2, viewerIds: ["sunday-school", "education-chair"] });
    await w("claims/c4/rounds/1/private/contact", { phone: "x" });

    await w("claims/c1/files/f1", { fileId: "f1" });
    await w("claims/c1/events/e1", { type: "submitted", round: 1 });
    await w("claims/c1/private/contact", { phone: "x" });
    await w("claims/c1/finance/duplicateReview", { candidates: [] });
    await w("claims/c1/duplicateRefs/1", { round: 1, receipts: {} });
    await w("settings/features", { ownDuplicateCheck: true });
    for (const path of SIGNATURE_PATHS) await w(path, { sample: true });
    await w("claims/c1/rounds/1", { round: 1, viewerIds: ["new-life-evangelism", "evangelism-chair"] });

    await w("users/new-life-evangelism", { accountId: "new-life-evangelism", status: "active" });
    await w("users/new-life-evangelism/notifyEmails/e1", { email: "a@example.com" });
    await w("users/new-life-evangelism/holders/1", { holderName: "x" });
    await w("users/finance", { accountId: "finance", status: "active" });

    await w("payments/p1", { status: "sent", nextReminderOn: "2026-12-10" });
    await w("checkNumbers/10234", { paymentId: "p1" });
    await w("roles/finance", { activeAccounts: 1, openWork: 0 });
    await w("auditLogs/a1", { type: "x" });
    await w("merchantAliases/m1", { alias: "costco" });

    for (const p of ["drafts/d1", "drafts/d1/slots/s1", "mailEvents/m1", "mailJobs/j1", "registrationRequests/r1",
      "verifiedDevices/v1", "counters/claims-2026", "jobRuns/x", "credentialOps/o1", "receiptFileHashes/h",
      "receiptMetaKeys/k", "receiptFingerprints/f", "submitDecisions/s", "settings/app", "settings/admins",
      "recoveryDeliveries/r", "operatorRecoveries/o", "stats/2026-11"]) {
      await w(p, { x: 1 });
    }
  });
});

afterAll(async () => {
  await env?.cleanup();
});

/** Firestore client for a login with the right token (admins get TOTP unless overridden). */
function as(uid: Login | string, o: StaffTokenOpts = {}) {
  const isAdmin = uid === "admin" || uid === "enrolling";
  return env.authenticatedContext(uid, staffTokenOpts(uid, { totp: isAdmin, ...o })).firestore();
}
const anon = () => env.authenticatedContext("anon1", anonTokenOpts()).firestore();
const unauth = () => env.unauthenticatedContext().firestore();

const canGet = (db: ReturnType<typeof as>, p: string) => assertSucceeds(db.doc(p).get());
const cannotGet = (db: ReturnType<typeof as>, p: string) => assertFails(db.doc(p).get());

describe("code collections (committees, departments, itemCodes)", () => {
  it("finance and admin read all; chair reads only own committee; dept, anon, unauth read nothing", async () => {
    for (const u of ["fin", "admin"] as const) {
      await canGet(as(u), "committees/20");
      await canGet(as(u), "departments/20.1");
      await canGet(as(u), "itemCodes/20.101");
      await assertSucceeds(as(u).collection("itemCodes").get());
    }
    await canGet(as("chair"), "committees/10");
    await canGet(as("chair"), "departments/10.1");
    await canGet(as("chair"), "itemCodes/10.102");
    await cannotGet(as("chair"), "committees/20");
    await cannotGet(as("chair"), "departments/20.1");
    await cannotGet(as("chair"), "itemCodes/20.101");
    for (const db of [as("dept"), anon(), unauth()]) {
      await cannotGet(db, "committees/10");
      await cannotGet(db, "departments/10.1");
      await cannotGet(db, "itemCodes/10.102");
    }
  });

  it("chair list queries must be scoped to own committee", async () => {
    const db = as("chair");
    const r = await assertSucceeds(db.collection("departments").where("committeeCode", "==", "10").get());
    expect(r.size).toBe(1);
    await assertSucceeds(db.collection("itemCodes").where("committeeCode", "==", "10").get());
    await assertSucceeds(db.collection("committees").where("code", "==", "10").get());
    await assertFails(db.collection("departments").get());
    await assertFails(db.collection("itemCodes").where("committeeCode", "==", "20").get());
    await assertFails(db.collection("itemCodes").where("departmentCode", "==", "10.1").get());
  });
});

describe("claims", () => {
  it("viewer or assignee can get; others cannot", async () => {
    await canGet(as("dept"), "claims/c1");
    await canGet(as("dept"), "claims/c3"); // assignee only
    await canGet(as("chair"), "claims/c1");
    await cannotGet(as("dept"), "claims/c2");
    await cannotGet(as("chair"), "claims/c2");
    await cannotGet(as("dept2"), "claims/c1");
    for (const u of ["fin", "admin"] as const) {
      await canGet(as(u), "claims/c1");
      await canGet(as(u), "claims/c2");
    }
    await cannotGet(anon(), "claims/c1");
    await cannotGet(unauth(), "claims/c1");
  });

  it("list queries: assignee/viewer array-contains me allowed, everything else denied for dept/chair", async () => {
    const db = as("dept");
    const pending = await assertSucceeds(
      db.collection("claims").where("currentAssigneeIds", "array-contains", "new-life-evangelism").orderBy("submittedAt", "desc").get());
    expect(pending.docs.map((d) => d.id).sort()).toEqual(["c1", "c3"]);
    const hist = await assertSucceeds(
      db.collection("claims").where("viewerIds", "array-contains", "new-life-evangelism").orderBy("submittedAt", "desc").get());
    expect(hist.docs.map((d) => d.id)).toEqual(["c1"]);
    await assertSucceeds(as("chair").collection("claims").where("viewerIds", "array-contains", "evangelism-chair").get());

    await assertFails(db.collection("claims").get());
    await assertFails(db.collection("claims").where("status", "==", "dept_review").get());
    await assertFails(db.collection("claims").where("viewerIds", "array-contains", "sunday-school").get());
    await assertFails(db.collection("claims").where("currentAssigneeIds", "array-contains", "evangelism-chair").get());
    await assertFails(as("chair").collection("claims").where("viewerIds", "array-contains", "new-life-evangelism").get());
  });

  it("finance and admin can run status queries", async () => {
    for (const u of ["fin", "admin"] as const) {
      const r = await assertSucceeds(
        as(u).collection("claims").where("status", "in", ["finance_review", "check_pending"]).orderBy("submittedAt", "desc").get());
      expect(r.docs.map((d) => d.id)).toEqual(["c2"]);
    }
    await assertFails(anon().collection("claims").where("status", "in", ["finance_review"]).get());
  });

  it("files, events, private/contact, finance/duplicateReview: finance and admin only", async () => {
    for (const p of ["claims/c1/files/f1", "claims/c1/events/e1", "claims/c1/private/contact", "claims/c1/finance/duplicateReview"]) {
      await canGet(as("fin"), p);
      await canGet(as("admin"), p);
      await cannotGet(as("dept"), p); // viewer and assignee of c1
      await cannotGet(as("chair"), p);
      await cannotGet(anon(), p);
    }
    await assertSucceeds(as("fin").collection("claims/c1/events").get());
    await assertFails(as("dept").collection("claims/c1/events").get());
    await assertFails(as("dept").collection("claims/c1/files").get());
  });

  it("duplicateRefs (6.10, 10.2): functions only — not even finance or admin can read; settings/features too", async () => {
    for (const p of ["claims/c1/duplicateRefs/1", "settings/features"]) {
      for (const c of [as("fin"), as("admin"), as("dept"), as("chair"), anon()]) await cannotGet(c, p);
    }
    for (const c of [as("fin"), as("admin"), as("dept")]) {
      await assertFails(c.collection("claims/c1/duplicateRefs").get());
      await assertFails(c.collectionGroup("duplicateRefs").get());
    }
  });

  it("Q70: signed proof, signature library and control records require server access", async () => {
    for (const client of [as("fin"), as("admin"), as("dept"), as("chair"), anon(), unauth()]) {
      for (const path of SIGNATURE_PATHS) {
        await cannotGet(client, path);
        await assertFails(client.doc(path).set({ sample: false }));
      }
      await assertFails(client.collectionGroup("approvalProofs").get());
    }
  });

  it("rounds: per-round viewerIds — former department sees its own past round, not the current claim", async () => {
    await cannotGet(as("dept"), "claims/c4");
    await canGet(as("dept"), "claims/c4/rounds/1");
    await cannotGet(as("dept"), "claims/c4/rounds/2");
    await canGet(as("dept2"), "claims/c4/rounds/2");
    await cannotGet(as("dept2"), "claims/c4/rounds/1");
    await canGet(as("fin"), "claims/c4/rounds/1");
    await canGet(as("admin"), "claims/c4/rounds/2");
    await assertSucceeds(as("dept").collection("claims/c4/rounds").where("viewerIds", "array-contains", "new-life-evangelism").get());
    await assertFails(as("dept").collection("claims/c4/rounds").get());
    // Round contact: finance/admin only, even for that round's viewers.
    await cannotGet(as("dept"), "claims/c4/rounds/1/private/contact");
    await canGet(as("fin"), "claims/c4/rounds/1/private/contact");
    await canGet(as("admin"), "claims/c4/rounds/1/private/contact");
  });
});

describe("users", () => {
  it("self (linked login) and admin only; subcollections are functions only", async () => {
    await canGet(as("dept"), "users/new-life-evangelism");
    await canGet(as("admin"), "users/new-life-evangelism");
    await cannotGet(as("dept"), "users/finance");
    await cannotGet(as("chair"), "users/new-life-evangelism");
    await cannotGet(as("fin"), "users/new-life-evangelism");
    await canGet(as("fin"), "users/finance");
    await assertSucceeds(as("admin").collection("users").where("status", "==", "active").get());
    await assertFails(as("dept").collection("users").get());
    for (const db of [as("dept"), as("admin")]) {
      await cannotGet(db, "users/new-life-evangelism/notifyEmails/e1");
      await cannotGet(db, "users/new-life-evangelism/holders/1");
    }
  });
});

describe("finance collections", () => {
  it("payments, checkNumbers, roles, auditLogs: finance and admin; merchantAliases: finance only", async () => {
    for (const p of ["payments/p1", "checkNumbers/10234", "roles/finance", "auditLogs/a1"]) {
      await canGet(as("fin"), p);
      await canGet(as("admin"), p);
      await cannotGet(as("dept"), p);
      await cannotGet(as("chair"), p);
      await cannotGet(anon(), p);
    }
    await canGet(as("fin"), "merchantAliases/m1");
    await cannotGet(as("admin"), "merchantAliases/m1");
    await cannotGet(as("dept"), "merchantAliases/m1");
    await assertSucceeds(as("fin").collection("payments").where("status", "==", "sent").get());
  });

  it("functions-only collections are unreadable by everyone, including admin", async () => {
    const paths = ["authAccounts/fin", "authAccounts/admin", "drafts/d1", "drafts/d1/slots/s1", "mailEvents/m1", "mailJobs/j1",
      "registrationRequests/r1", "verifiedDevices/v1", "counters/claims-2026", "jobRuns/x", "credentialOps/o1",
      "receiptFileHashes/h", "receiptMetaKeys/k", "receiptFingerprints/f", "submitDecisions/s", "settings/app",
      "settings/admins", "recoveryDeliveries/r", "operatorRecoveries/o", "stats/2026-11"];
    for (const p of paths) {
      await cannotGet(as("admin"), p);
      await cannotGet(as("fin"), p);
      await cannotGet(anon(), p);
    }
  });
});

describe("session validity (10.1.3)", () => {
  it("retired, abandoned and enrolling logins have no rights", async () => {
    await cannotGet(as("retired"), "claims/c1");
    await cannotGet(as("retired"), "users/new-life-evangelism");
    await cannotGet(as("abandoned"), "claims/c1");
    await cannotGet(as("enrolling"), "users/new-life-evangelism"); // even with TOTP
    await cannotGet(as("retiredFin"), "payments/p1");
    await assertFails(as("retired").collection("claims").where("currentAssigneeIds", "array-contains", "new-life-evangelism").get());
  });

  it("a mustChange login (admin-set password) has no read rights; mustChange false reads normally", async () => {
    await cannotGet(as("deptMust"), "claims/c1");
    await cannotGet(as("deptMust"), "users/new-life-evangelism");
    await cannotGet(as("finMust"), "payments/p1");
    await cannotGet(as("finMust"), "claims/c2");
    await assertFails(as("deptMust").collection("claims").where("currentAssigneeIds", "array-contains", "new-life-evangelism").get());
    await canGet(as("deptChanged"), "claims/c1");
    await canGet(as("deptChanged"), "users/new-life-evangelism");
  });

  it("login with no authAccounts doc has no rights", async () => {
    await cannotGet(as("ghost"), "claims/c1");
    await cannotGet(as("ghost"), "payments/p1");
  });

  it("token email must be exactly {uid}@accounts.invalid", async () => {
    await cannotGet(as("dept", { email: "someone@example.com" }), "claims/c1");
    await cannotGet(as("dept", { email: "fin@accounts.invalid" }), "claims/c1");
    await cannotGet(as("dept", { email: null }), "claims/c1");
    await cannotGet(as("fin", { email: "FIN@accounts.invalid" }), "payments/p1");
  });

  it("only the password provider counts", async () => {
    await cannotGet(as("dept", { provider: "anonymous" }), "claims/c1");
    await cannotGet(as("fin", { provider: "custom" }), "payments/p1");
    // Anonymous session whose uid happens to match a login: still no staff rights.
    const db = env.authenticatedContext("fin", { ...anonTokenOpts(), email: "fin@accounts.invalid" }).firestore();
    await cannotGet(db, "payments/p1");
  });

  it("sessions expire 30 days after sign-in", async () => {
    const day = 86400;
    await canGet(as("fin", { authTime: nowSec() - 29 * day }), "payments/p1");
    await cannotGet(as("fin", { authTime: nowSec() - 30 * day - 5 }), "payments/p1");
    await cannotGet(as("dept", { authTime: nowSec() - 31 * day }), "claims/c1");
  });

  it("admin requires a TOTP second factor; others do not", async () => {
    await cannotGet(as("admin", { totp: false }), "payments/p1");
    await cannotGet(as("admin", { totp: false }), "users/new-life-evangelism");
    await canGet(as("admin", { totp: true }), "payments/p1");
    await canGet(as("fin", { totp: false }), "payments/p1");
  });

  it("production rules ignore a dev mfa:'off' login (9.10.1 B)", async () => {
    await cannotGet(as("adminOff", { totp: false }), "payments/p1");
    await canGet(as("adminOff", { totp: true }), "payments/p1");
  });
});

describe("client writes are denied everywhere (10.1.1)", () => {
  it("no account type can create, update or delete", async () => {
    const targets = ["claims/c1", "claims/new", "claims/c1/events/e2", "claims/c1/rounds/1", "claims/c1/finance/duplicateReview",
      "users/new-life-evangelism", "users/new-life-evangelism/notifyEmails/e9", "authAccounts/dept", "authAccounts/anon1",
      "committees/10", "itemCodes/10.102", "payments/p1", "checkNumbers/1", "roles/finance", "auditLogs/a2",
      "merchantAliases/m1", "drafts/d1", "drafts/d1/slots/s1", "mailEvents/x", "settings/app",
      "claims/c1/duplicateRefs/1", "settings/features"];
    const clients = [as("fin"), as("admin"), as("chair"), as("dept"), anon(), unauth()];
    for (const db of clients) {
      for (const p of targets) {
        await assertFails(db.doc(p).set({ x: 2 }));
        await assertFails(db.doc(p).update({ x: 2 }));
        await assertFails(db.doc(p).delete());
      }
    }
  });
});
