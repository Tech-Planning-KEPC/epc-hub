// Dev admin MFA switch (design 9.10.1 B, 22nd review I7): the off/revert checks compare the DEPLOYED Firestore rules
// with the repository rules (whitespace-normalized) and read the deployed function env; progress is resumable.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/env", async (orig) => ({
  ...(await orig<typeof import("../../src/lib/env")>()),
  currentProjectId: () => "epc-claims-dev",
  isDevProject: () => true,
}));

import { auth, db } from "../../src/lib/firebase";
import {
  DEV_RULES_EXCEPTION,
  DEV_RULES_MARKER,
  devAdminMfa,
  deployedStateProblems,
  devRulesFrom,
  normalizeRules,
  progressRef,
  type DeployedState,
} from "../../src/accounts/devMfa";
import { resetEmulators, seedActiveAccount } from "../helpers";

const CANON = readFileSync(resolve(__dirname, "../../../firestore.rules"), "utf8");
const DEV = devRulesFrom(CANON);

describe("deployed state comparison (no network)", () => {
  it("normalizes whitespace only", () => {
    expect(normalizeRules("a  b\r\n\tc \n")).toBe("a b c");
    expect(normalizeRules("allow read: if x;")).not.toBe(normalizeRules("allow read: if y;"));
  });

  it("revert: accepts exactly the repository rules (reformatted whitespace too) and no ADMIN_TOTP=off", () => {
    expect(deployedStateProblems("revert", CANON, [CANON], {})).toEqual([]);
    expect(deployedStateProblems("revert", CANON, [CANON.replace(/\n/g, "\r\n  ")], { RATE_LIMITS: "off" })).toEqual([]);
    expect(deployedStateProblems("revert", CANON, [CANON], { ADMIN_TOTP: "" })).toEqual([]);
  });

  it("revert: refuses the dev rules, other edits, extra files and a deployed ADMIN_TOTP=off", () => {
    expect(deployedStateProblems("revert", CANON, [DEV], {})).toHaveLength(1);
    // The old check only looked for the exception string: a differently spelled exception now fails too.
    const sneaky = CANON.replace(DEV_RULES_MARKER, "|| acct().get(\"mfa\", \"\") == \"off\"");
    expect(sneaky.includes(DEV_RULES_EXCEPTION)).toBe(false);
    expect(deployedStateProblems("revert", CANON, [sneaky], {})).toHaveLength(1);
    expect(deployedStateProblems("revert", CANON, [CANON.replace("allow", "allow /*x*/")], {})).toHaveLength(1);
    expect(deployedStateProblems("revert", CANON, [CANON, "x"], {})).toHaveLength(1);
    expect(deployedStateProblems("revert", CANON, [], {})).toHaveLength(1);
    expect(deployedStateProblems("revert", CANON, [CANON], { ADMIN_TOTP: "off" })).toEqual(["deployed functions still have ADMIN_TOTP=off"]);
    expect(deployedStateProblems("revert", CANON, [DEV], { ADMIN_TOTP: "off" })).toHaveLength(2);
  });

  it("off: needs the dev rules built from the repository rules and ADMIN_TOTP=off deployed", () => {
    expect(deployedStateProblems("off", CANON, [DEV], { ADMIN_TOTP: "off" })).toEqual([]);
    expect(deployedStateProblems("off", CANON, [CANON], { ADMIN_TOTP: "off" })).toHaveLength(1);
    expect(deployedStateProblems("off", CANON, [DEV], {})).toEqual(["deployed functions do not have ADMIN_TOTP=off"]);
  });

  it("refuses a repository rules file that carries the exception or lost the marker", () => {
    expect(deployedStateProblems("revert", DEV, [DEV], {}).length).toBeGreaterThan(0);
    expect(() => devRulesFrom(CANON.replace(DEV_RULES_MARKER, ""))).toThrow(/marker/);
  });
});

function fakeDeployed(files: string[], env: Record<string, string>): DeployedState & { calls: number } {
  const s = {
    calls: 0,
    async firestoreRules() {
      s.calls++;
      return files;
    },
    async functionEnv() {
      return env;
    },
  };
  return s;
}

describe("devAdminMfa with injected deployed state (emulator)", () => {
  beforeEach(async () => {
    await resetEmulators();
  });

  it("revert refuses before touching any admin when the deployed rules are not the repository rules", async () => {
    const uid = await seedActiveAccount("admin", "admin", null);
    await db.doc(`authAccounts/${uid}`).update({ mfa: "off" });
    await expect(devAdminMfa({ mode: "revert", operator: "op@kepc.org", canonicalRules: CANON, deployed: fakeDeployed([DEV], {}) })).rejects.toThrow(/refused/);
    await expect(
      devAdminMfa({ mode: "revert", operator: "op@kepc.org", canonicalRules: CANON, deployed: fakeDeployed([CANON], { ADMIN_TOTP: "off" }) }),
    ).rejects.toThrow(/ADMIN_TOTP=off/);
    expect((await db.doc(`authAccounts/${uid}`).get()).get("mfa")).toBe("off");
    expect((await progressRef().get()).exists).toBe(false);
  });

  it("off then revert; an interrupted run resumes without repeating finished steps", async () => {
    const a = await seedActiveAccount("admin", "admin", null, { createAuthUser: true });
    const b = await seedActiveAccount("admin2", "admin", null, { createAuthUser: true });
    const off = await devAdminMfa({ mode: "off", operator: "op@kepc.org", canonicalRules: CANON, deployed: fakeDeployed([DEV], { ADMIN_TOTP: "off" }) });
    expect(off.admins.map((x) => [x.accountId, x.mfa, x.factorsAfter]).sort()).toEqual([
      ["admin", "off", 0],
      ["admin2", "off", 0],
    ]);
    expect((await progressRef().get()).get("status")).toBe("done");

    // A revert interrupted after admin's audit: resumed, admin is not audited again, admin2 finishes.
    await progressRef().set({
      runId: "revert_test",
      mode: "revert",
      status: "running",
      operator: "op@kepc.org",
      startedAt: new Date(),
      admins: { [a]: { accountId: "admin", factorsBefore: 0, steps: ["cleared", "audited"] } },
    });
    const auditsBefore = (await db.collection("auditLogs").where("action", "==", "admin.mfa_dev_revert").get()).size;
    const rev = await devAdminMfa({ mode: "revert", operator: "op@kepc.org", canonicalRules: CANON, deployed: fakeDeployed([CANON], {}) });
    expect([rev.runId, rev.resumed]).toEqual(["revert_test", true]);
    expect(rev.admins.every((x) => x.mfa === null)).toBe(true);
    const audits = await db.collection("auditLogs").where("action", "==", "admin.mfa_dev_revert").get();
    expect(audits.size - auditsBefore).toBe(1);
    expect(audits.docs.map((d) => d.get("target"))).toContain("users/admin2");
    const prog = (await progressRef().get()).data()!;
    expect(prog.status).toBe("done");
    expect(prog.admins[b].steps).toEqual(["cleared", "audited"]);

    // Running it again is a new, no-op run (state unchanged).
    const again = await devAdminMfa({ mode: "revert", operator: "op@kepc.org", canonicalRules: CANON, deployed: fakeDeployed([CANON], {}) });
    expect(again.resumed).toBe(false);
    expect(again.admins.every((x) => x.mfa === null)).toBe(true);
    expect((await auth.getUser(a)).multiFactor?.enrolledFactors?.length ?? 0).toBe(0);
  });
});
