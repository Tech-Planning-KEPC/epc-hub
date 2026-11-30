import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/lib/firebase";
import { initMailSender, parseSenderInput } from "../../src/mail/initSender";
import { resetEmulators } from "../helpers";
import { ACTIVE, useFakeSecrets } from "./setup";

const input = { fromAddress: "Tech-Planning@kepc.org", fromName: "임마누엘장로교회 지출청구", smtpUser: "tech-planning@kepc.org", secretVersion: "1" };

describe("operator first sender setup (17.4 G3)", () => {
  beforeEach(async () => {
    await resetEmulators();
    useFakeSecrets();
  });

  it("refuses non-kepc.org addresses, missing name and non-numeric versions", () => {
    expect(() => parseSenderInput({ ...input, fromAddress: "a@gmail.com" })).toThrow(/--from/);
    expect(() => parseSenderInput({ ...input, smtpUser: "a@kepc.org.evil.com" })).toThrow(/--smtp-user/);
    expect(() => parseSenderInput({ ...input, fromName: " " })).toThrow(/--name/);
    expect(() => parseSenderInput({ ...input, secretVersion: "latest" })).toThrow(/--secret-version/);
    expect(() => parseSenderInput({ ...input, secretVersion: "0" })).toThrow(/--secret-version/);
    expect(parseSenderInput(input)).toEqual({ ...input, fromAddress: "tech-planning@kepc.org", secretVersion: 1 });
  });

  it("writes active on a fresh seed doc and bumps version, with an audit entry", async () => {
    await db.doc("settings/mail").set({ version: 0, active: null, pending: null, previous: null });
    const r = await initMailSender({ ...input, operator: "op@kepc.org" });
    expect(r.version).toBe(1);
    const d = (await db.doc("settings/mail").get()).data()!;
    expect(d.active).toEqual({ fromAddress: "tech-planning@kepc.org", fromName: input.fromName, smtpUser: "tech-planning@kepc.org", secretVersion: 1 });
    expect(d.version).toBe(1);
    expect(d.previous).toBeNull();
    const audit = await db.collection("auditLogs").where("action", "==", "mail.sender.operator_init").get();
    expect(audit.size).toBe(1);
    expect(audit.docs[0].get("details.operator")).toBe("op@kepc.org");
  });

  it("keeps the old sender as previous on re-run", async () => {
    await db.doc("settings/mail").set({ version: 4, active: ACTIVE, pending: { changeId: "x", baseVersion: 4 }, previous: null });
    const r = await initMailSender({ ...input, fromAddress: "office@kepc.org", checkSecret: false, secretVersion: 7 });
    expect(r).toMatchObject({ version: 5, previous: ACTIVE, clearedPending: true });
    const d = (await db.doc("settings/mail").get()).data()!;
    expect(d.pending).toBeNull();
    expect(d.active.fromAddress).toBe("office@kepc.org");
  });

  it("refuses an unreadable secret version and writes nothing", async () => {
    await expect(initMailSender({ ...input, secretVersion: 9 })).rejects.toThrow(/version 9 cannot be read/);
    expect((await db.doc("settings/mail").get()).exists).toBe(false);
  });
});
