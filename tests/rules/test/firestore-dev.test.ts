// Dev rule set (design 9.10.1 B, Q47): built from firestore.rules by filling the marker, as scripts/deploy.sh does.
// Loaded on a separate emulator project so it never replaces the production rules other tests use.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertFails, assertSucceeds, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { DEV_RULES_EXCEPTION, DEV_RULES_MARKER, devFirestoreRules, makeEnv, prodFirestoreRules, staffTokenOpts } from "./env";

let env: RulesTestEnvironment;

beforeAll(async () => {
  env = await makeEnv({ firestoreRules: devFirestoreRules(), projectSuffix: "-devrules" });
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.doc("authAccounts/adminOff").set({ accountId: "admin", accountType: "admin", scopeCode: null, status: "active", mfa: "off" });
    await db.doc("authAccounts/adminTotp").set({ accountId: "admin", accountType: "admin", scopeCode: null, status: "active" });
    await db.doc("payments/p1").set({ status: "sent" });
  });
});
afterAll(async () => env?.cleanup());

const get = (uid: string, totp: boolean) => env.authenticatedContext(uid, staffTokenOpts(uid, { totp })).firestore().doc("payments/p1").get();

describe("dev rule set", () => {
  it("the production file keeps only the marker; the dev set adds the exception once", () => {
    expect(prodFirestoreRules()).toContain(DEV_RULES_MARKER);
    expect(prodFirestoreRules()).not.toContain("acct().get('mfa'");
    expect(devFirestoreRules().split(DEV_RULES_EXCEPTION).length).toBe(2);
  });

  it("an admin login marked mfa:'off' reads without TOTP; other admins still need TOTP", async () => {
    await assertSucceeds(get("adminOff", false));
    await assertFails(get("adminTotp", false));
    await assertSucceeds(get("adminTotp", true));
  });
});
