import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { expandEvent } from "../../src/mail/expand";
import { processJob } from "../../src/mail/send";
import { resetEmulators } from "../helpers";
import { addEvent, outbox, seedSettings, useJsonTransport } from "./setup";

const reportId = "d_reportfixture1";
const destination = "reports-fixture@kepc.org";

beforeEach(async () => {
  await resetEmulators();
  await seedSettings();
  useJsonTransport();
  vi.stubEnv("MAIL_MODE", "live");
  vi.stubEnv("MAIL_SANDBOX_TO", destination);
});
afterEach(() => vi.unstubAllEnvs());

async function reportEvent(expiry: number) {
  const expiresAt = Timestamp.fromMillis(expiry);
  await db.doc(`problemReports/${reportId}`).set({ reportNumber: "R-20261202-0001", text: "Example <b>text</b>",
    email: "reporter@example.test", device: { browser: "safari" }, expiresAt });
  return addEvent({ type: "problem_report", to: [{ kind: "address", email: destination }],
    data: { reportId, destinationVersion: 0, expiresAt } });
}

describe("problem report delivery", () => {
  it("uses the test destination even in live mode and escapes report text without auto-linking it", async () => {
    await db.doc("settings/mail").update({ problemReportTo: "other-fixture@kepc.org" });
    const eventId = await reportEvent(Date.now() + 60_000);
    const { jobIds } = await expandEvent(eventId);
    expect(await processJob(jobIds[0])).toBe("sent");
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ to: destination, subject: "[문제 신고] R-20261202-0001" });
    expect(outbox[0].text).toContain("Example <b>text</b>");
    expect(outbox[0].html).toContain("&lt;b&gt;text&lt;/b&gt;");
    expect(outbox[0].html).not.toContain("<a ");
    expect(outbox[0]).not.toHaveProperty("replyTo");
  });

  it("cancels expired reports and refuses to move an existing job to a different destination", async () => {
    const expired = await reportEvent(Date.now() - 1000);
    const first = await expandEvent(expired);
    expect(await processJob(first.jobIds[0])).toBe("cancelled");
    const active = await reportEvent(Date.now() + 60_000);
    const second = await expandEvent(active);
    vi.stubEnv("MAIL_SANDBOX_TO", "replacement-fixture@kepc.org");
    expect(await processJob(second.jobIds[0])).toBe("failed");
    expect((await db.doc(`mailEvents/${active}`).get()).get("status")).toBe("config_error");
    expect(outbox).toHaveLength(0);
  });
});
