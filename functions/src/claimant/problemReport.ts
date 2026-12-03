import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { denied, invalid, notFound, precondition, tooMany } from "../lib/errors";
import { db, Timestamp } from "../lib/firebase";
import { enqueueMail } from "../lib/mailEvents";
import { raiseAlert } from "../lib/opsAlert";
import { problemReportDestination, requireReportAppCheck } from "../lib/problemReportPolicy";
import { prepareLimits } from "../lib/rateLimit";
import { clientIp, requireAnonymous } from "../lib/session";
import { pacificDate } from "../shared/time";
import { draftIdSchema, draftRef, loadDraftInTx, requireVerified } from "./drafts";

const allowedDevice = {
  screen: ["home", "claim_new", "claim_view", "claim_edit", "claim_cancel", "claim_deposit", "login", "register", "password", "staff_queue", "staff_claim_detail", "admin", "unknown"],
  browser: ["safari", "chrome", "kakaotalk", "samsung", "firefox", "edge", "other"],
  os: ["ios", "android", "windows", "mac", "other"],
  width: ["<360", "360-639", "640-1023", ">=1024"],
} as const;

export function sanitizeProblemReport(input: string): string {
  return input.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, "").trim();
}

function deviceInfo(input: Record<string, unknown> = {}) {
  return Object.fromEntries(Object.entries({ ...allowedDevice, version: [] }).flatMap(([key, values]) => {
    const value = input[key];
    if (typeof value !== "string") return [];
    if (key === "version" ? /^[A-Za-z0-9._-]{1,40}$/.test(value) : (values as readonly string[]).includes(value)) return [[key, value]];
    return [];
  }));
}

export const resetProblemReportEmailDef = defineCallable({ schema: z.object({ draftId: draftIdSchema }) }, async ({ draftId }, req) => {
  const { uid } = requireAnonymous(req);
  requireReportAppCheck(req);
  const ref = draftRef(draftId);
  await db.runTransaction(async (tx) => {
    const draft = (await tx.get(ref)).data();
    if (!draft) notFound("draft_not_found");
    if (draft.uid !== uid) denied("draft_not_owned");
    if (draft.kind !== "report") precondition("draft_wrong_kind");
    if (draft.status === "submitted") precondition("draft_expired");
    if (draft.status !== "open") return;
    tx.update(ref, { status: "void", email: null, emailKey: null, emailVerifiedAt: null, emailVerifiedBy: null, emailCode: null });
  });
  return { reset: true as const };
});

export const submitProblemReportDef = defineCallable({ schema: z.object({
  draftId: draftIdSchema,
  text: z.string().max(4000),
  device: z.record(z.string(), z.unknown()).optional(),
}) }, async ({ draftId, text, device }, req) => {
  const { uid } = requireAnonymous(req);
  requireReportAppCheck(req);
  const now = Date.now();
  const day = pacificDate(new Date(now));
  const body = sanitizeProblemReport(text);
  const result = await db.runTransaction(async (tx) => {
    const d = await loadDraftInTx(tx, uid, draftId, ["report"]);
    if (d.status === "submitted" && d.reportNumber) return { reportNumber: d.reportNumber };
    if (d.status !== "open") precondition("draft_expired");
    const { email, emailKey } = requireVerified(d);
    if (d.emailVerifiedBy !== "code" || now - d.emailVerifiedAt!.toMillis() >= 30 * 60_000) precondition("email_not_verified");
    if (body.length < 10 || body.length > 2000) invalid("problem_report_length");

    const counter = db.doc("counters/problem-report-" + day);
    const [daily, settings, limits] = await Promise.all([
      tx.get(counter),
      tx.get(db.doc("settings/mail")),
      prepareLimits(tx, [
        { key: "problemReport:email:" + day + ":" + emailKey, max: 5, windowSeconds: 172800, dateScoped: true },
        { key: "problemReport:ip:" + clientIp(req), max: 5, windowSeconds: 3600 },
      ]),
    ]);
    const count = Number(daily.get("count") ?? 0);
    if (count >= 50) {
      const alert = daily.get("limitAlerted") !== true;
      if (alert) tx.update(counter, { limitAlerted: true });
      return { alert };
    }
    if (limits.over) tooMany("problem_report_rate_limited");
    const reportNumber = "R-" + day.replace(/-/g, "") + "-" + String(count + 1).padStart(4, "0");
    const expiresAt = Timestamp.fromMillis(now + 90 * 86400_000);
    const destination = problemReportDestination(settings.data());
    limits.commit();
    tx.set(counter, { count: count + 1, expiresAt: Timestamp.fromMillis(now + 3 * 86400_000) });
    tx.create(db.doc("problemReports/" + draftId), {
      reportNumber, text: body, email, device: deviceInfo(device), createdAt: Timestamp.fromMillis(now), expiresAt, status: "new",
    });
    enqueueMail(tx, {
      type: "problem_report",
      to: destination ? [{ kind: "address", email: destination.address }] : [],
      data: { reportId: draftId, destinationVersion: destination?.version ?? null, expiresAt },
    });
    tx.update(draftRef(draftId), { status: "submitted", submittedAt: Timestamp.fromMillis(now), reportNumber });
    return { reportNumber };
  });
  if (!result.reportNumber) {
    if (result.alert) await raiseAlert("problem_report_limit", "문제 신고의 하루 접수 한도에 도달했습니다.", day);
    tooMany("problem_report_rate_limited");
  }
  return { reportNumber: result.reportNumber };
});
