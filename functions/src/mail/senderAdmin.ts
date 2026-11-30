// Admin sender change (design.md 7.2 관리자의 발송 설정 변경, Q20):
// request (pending + test mail with the pending config) → same admin confirms via the one-time link → apply.
// The app password is only ever passed to Secret Manager as a NEW version; only its number is stored.
import { MAIL_ADMIN_SA } from "../lib/serviceAccounts";
import { z } from "zod";
import { PATHS } from "../shared/urls";
import { pacificDate } from "../shared/time";
import { defineCallable } from "../lib/callable";
import { db, FieldValue } from "../lib/firebase";
import { denied, fail, invalid, precondition } from "../lib/errors";
import { randomId, verifyToken, type TokenPayload } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { hitLimits } from "../lib/rateLimit";
import { mailMode } from "../lib/settings";
import { actorOf, recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { writeAudit } from "../lib/audit";
import {
  isAllowedSenderAddress,
  isValidSenderConfig,
  MAIL_SETTINGS_REF,
  normalizeEmail,
  parseMailSettings,
  type PendingSenderChange,
  type SenderConfig,
} from "./config";
import { getSecretStore } from "./transport";

const RECENT_AUTH = 300; // 최근 5분 안의 재인증 (7.2 권한)
const CONFIRM_TTL_DAYS = 1 / 48; // 30분
export const CONFIRM_PURPOSE = "mail_sender_confirm";

const requireAdmin = (req: Parameters<typeof requireStaff>[0]) => requireStaff(req, { types: ["admin"], recentAuthSeconds: RECENT_AUTH });

async function hasVerifiedNotifyEmail(accountId: string): Promise<boolean> {
  const q = await db.collection(`users/${accountId}/notifyEmails`).where("status", "==", "verified").limit(1).get();
  return !q.empty;
}

/** Replace any pending change with a new one and enqueue its test mail, in one transaction. */
async function createPending(s: StaffSession, config: SenderConfig, kind: PendingSenderChange["kind"]): Promise<{ changeId: string }> {
  const changeId = randomId(12);
  await db.runTransaction(async (tx) => {
    const user = await recheckStaffInTx(tx, s);
    const cur = parseMailSettings((await tx.get(MAIL_SETTINGS_REF())).data());
    const pending: PendingSenderChange = {
      changeId,
      kind,
      requestedBy: { accountId: s.accountId, authUid: s.uid },
      baseVersion: cur.version,
      config,
      requestedAt: FieldValue.serverTimestamp(),
      testStatus: "queued",
    };
    tx.set(MAIL_SETTINGS_REF(), { pending, version: cur.version }, { merge: true });
    enqueueMail(tx, {
      type: "mail_sender_test",
      to: [{ kind: "account", accountId: s.accountId, holderRound: user.holderRound }],
      data: {
        fromAddress: config.fromAddress,
        link: { purpose: CONFIRM_PURPOSE, path: PATHS.adminMailConfirm, ttlDays: CONFIRM_TTL_DAYS, payload: { changeId, accountId: s.accountId, baseVersion: cur.version } },
      },
    });
    const a = actorOf(s, user);
    writeAudit(tx, {
      action: kind === "revert" ? "mail.sender.revert_request" : "mail.sender.change_request",
      actor: { accountId: a.accountId, authUid: a.authUid },
      target: "settings/mail",
      details: { changeId, baseVersion: cur.version, fromAddress: config.fromAddress, fromName: config.fromName, smtpUser: config.smtpUser, secretVersion: config.secretVersion },
    });
  });
  return { changeId };
}

async function precheck(s: StaffSession) {
  await hitLimits([{ key: `mailSender:${s.accountId}`, max: 10, windowSeconds: 3600 }]);
  if (!(await hasVerifiedNotifyEmail(s.accountId))) precondition("no_notify_email");
}

export const adminUpdateMailSenderDef = defineCallable(
  {
    options: MAIL_ADMIN_SA ? { serviceAccount: MAIL_ADMIN_SA } : undefined,
    schema: z.object({
      mode: z.enum(["alias", "mailbox"]),
      fromAddress: z.string().trim().max(254),
      fromName: z.string().trim().min(1).max(60),
      smtpUser: z.string().trim().max(254).optional(),
      appPassword: z.string().max(64).optional(),
    }),
  },
  async (data, req) => {
    const s = await requireAdmin(req);
    const fromAddress = normalizeEmail(data.fromAddress);
    if (!isAllowedSenderAddress(fromAddress)) invalid("sender_domain_not_allowed");
    const cur = parseMailSettings((await MAIL_SETTINGS_REF().get()).data());

    let config: SenderConfig;
    if (data.mode === "alias") {
      // Same mailbox and app password; only the From address (a registered send-as alias) and name change.
      if (!isValidSenderConfig(cur.active)) precondition("sender_not_configured");
      config = { fromAddress, fromName: data.fromName, smtpUser: cur.active.smtpUser, secretVersion: cur.active.secretVersion };
      await precheck(s);
    } else {
      const smtpUser = normalizeEmail(data.smtpUser ?? "");
      if (!isAllowedSenderAddress(smtpUser)) invalid("sender_domain_not_allowed");
      const pass = (data.appPassword ?? "").replace(/\s+/g, "");
      if (!/^[a-zA-Z]{16}$/.test(pass)) invalid("app_password_format");
      await precheck(s);
      let secretVersion: number;
      try {
        secretVersion = await getSecretStore().addVersion(pass);
      } catch {
        // Never include the error text: it could contain request details.
        fail("unavailable", "secret_store_unavailable");
      }
      config = { fromAddress, fromName: data.fromName, smtpUser, secretVersion };
    }
    return createPending(s, config, "change");
  },
);

export const adminRevertMailSenderDef = defineCallable({ schema: z.object({}) }, async (_data, req) => {
  const s = await requireAdmin(req);
  const cur = parseMailSettings((await MAIL_SETTINGS_REF().get()).data());
  if (!isValidSenderConfig(cur.previous)) precondition("no_previous_sender");
  await precheck(s);
  return createPending(s, cur.previous, "revert");
});

interface ConfirmPayload extends TokenPayload {
  changeId: string;
  accountId: string;
  baseVersion: number;
}

export const confirmMailSenderChangeDef = defineCallable({ schema: z.object({ token: z.string().min(10).max(4096) }) }, async (data, req) => {
  const s = await requireAdmin(req);
  const t = verifyToken<ConfirmPayload>(data.token, CONFIRM_PURPOSE);
  if (!t) precondition("link_invalid");
  if (t.accountId !== s.accountId) denied("not_requester");

  return db.runTransaction(async (tx) => {
    const user = await recheckStaffInTx(tx, s);
    const cur = parseMailSettings((await tx.get(MAIL_SETTINGS_REF())).data());
    const p = cur.pending;
    // Link is single-use: applying clears `pending`, so a reused link finds no matching change.
    if (!p || p.changeId !== t.changeId) precondition("change_not_pending");
    if (p.requestedBy.accountId !== s.accountId) denied("not_requester");
    if (cur.version !== t.baseVersion || p.baseVersion !== t.baseVersion) precondition("sender_version_changed");
    if (!isValidSenderConfig(p.config)) precondition("sender_not_configured");

    const version = cur.version + 1;
    tx.set(
      MAIL_SETTINGS_REF(),
      {
        active: p.config,
        previous: cur.active ?? null,
        version,
        pending: null,
        lastApplied: { changeId: p.changeId, kind: p.kind, by: { accountId: s.accountId, authUid: s.uid }, at: FieldValue.serverTimestamp() },
      },
      { merge: true },
    );
    const a = actorOf(s, user);
    writeAudit(tx, {
      action: "mail.sender.apply",
      actor: { accountId: a.accountId, authUid: a.authUid },
      target: "settings/mail",
      details: { changeId: p.changeId, kind: p.kind, version, fromAddress: p.config.fromAddress, smtpUser: p.config.smtpUser, secretVersion: p.config.secretVersion },
    });
    return { applied: true, version };
  });
});

/** Read-only view for /admin/mail and /admin/mail/confirm. Opening the confirm link changes nothing (7.2 확인). */
export const adminGetMailSettingsDef = defineCallable(
  { schema: z.object({ token: z.string().max(4096).optional() }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"] });
    const cur = parseMailSettings((await MAIL_SETTINGS_REF().get()).data());
    const today = pacificDate(new Date());
    const counter = await db.doc(`counters/mail-sent-${today}`).get();
    let tokenCheck: string | undefined;
    if (data.token !== undefined) {
      const t = verifyToken<ConfirmPayload>(data.token, CONFIRM_PURPOSE);
      if (!t) tokenCheck = "link_invalid";
      else if (t.accountId !== s.accountId) tokenCheck = "not_requester";
      else if (!cur.pending || cur.pending.changeId !== t.changeId) tokenCheck = "change_not_pending";
      else if (cur.version !== t.baseVersion) tokenCheck = "sender_version_changed";
      else tokenCheck = "ok";
    }
    const p = cur.pending;
    const ms = (v: unknown) => (v && typeof (v as any).toMillis === "function" ? (v as any).toMillis() : null);
    return {
      mode: mailMode(),
      active: cur.active,
      version: cur.version,
      previous: cur.previous,
      pending: p
        ? {
            changeId: p.changeId,
            kind: p.kind,
            config: p.config,
            baseVersion: p.baseVersion,
            testStatus: p.testStatus,
            requestedBy: p.requestedBy.accountId,
            requestedAtMs: ms(p.requestedAt),
            mine: p.requestedBy.accountId === s.accountId,
          }
        : null,
      todaySent: Number(counter.get("count") ?? 0),
      tokenCheck,
    };
  },
);
