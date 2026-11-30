// Operator-only first sender setup (design.md 17.4 G3, 7.2). Used by scripts/init-mail-sender.ts.
// The admin sender-change flow (senderAdmin.ts) cannot bootstrap a fresh project: it needs a verified notify
// email, whose code mail needs a working sender. G3 therefore has the operator store the first app-password
// version in Secret Manager from their own terminal and record settings/mail.active directly, validated here.
// The password itself never passes through this code; only its numeric version is stored.
import { db, FieldValue } from "../lib/firebase";
import { writeAudit } from "../lib/audit";
import { isAllowedSenderAddress, isValidSenderConfig, MAIL_SETTINGS_REF, normalizeEmail, parseMailSettings, type SenderConfig } from "./config";
import { getSecretStore } from "./transport";

export interface InitSenderInput {
  fromAddress: string;
  fromName: string;
  smtpUser: string;
  secretVersion: number | string;
  /** Who ran the script (kept in the audit log). */
  operator?: string;
  /** Read the secret at that version first (no value is returned or printed). Default true. */
  checkSecret?: boolean;
}

export interface InitSenderResult {
  version: number;
  active: SenderConfig;
  previous: SenderConfig | null;
  /** A pending admin change existed; it is cleared because its baseVersion is no longer current. */
  clearedPending: boolean;
}

/** Validate operator input into a SenderConfig, or throw an Error with a plain message. */
export function parseSenderInput(i: InitSenderInput): SenderConfig {
  const fromAddress = normalizeEmail(String(i.fromAddress ?? ""));
  const smtpUser = normalizeEmail(String(i.smtpUser ?? ""));
  const fromName = String(i.fromName ?? "").trim();
  const v = typeof i.secretVersion === "number" ? i.secretVersion : /^\d+$/.test(String(i.secretVersion ?? "").trim()) ? Number(String(i.secretVersion).trim()) : NaN;
  if (!isAllowedSenderAddress(fromAddress)) throw new Error(`--from must be a kepc.org address (got "${i.fromAddress ?? ""}")`);
  if (!isAllowedSenderAddress(smtpUser)) throw new Error(`--smtp-user must be a kepc.org address (got "${i.smtpUser ?? ""}")`);
  if (!fromName || fromName.length > 100 || /[\r\n<>"]/.test(fromName)) throw new Error("--name is required (max 100 chars, no line breaks, <, > or \")");
  if (!Number.isSafeInteger(v) || v <= 0) throw new Error(`--secret-version must be a positive number like 1, never "latest" (got "${i.secretVersion ?? ""}")`);
  const cfg: SenderConfig = { fromAddress, fromName, smtpUser, secretVersion: v };
  if (!isValidSenderConfig(cfg)) throw new Error("invalid sender config");
  return cfg;
}

export async function initMailSender(i: InitSenderInput): Promise<InitSenderResult> {
  const cfg = parseSenderInput(i);
  if (i.checkSecret !== false) {
    try {
      await getSecretStore().access(cfg.secretVersion);
    } catch (e) {
      throw new Error(`GMAIL_APP_PASSWORD version ${cfg.secretVersion} cannot be read: ${(e as Error).message}`);
    }
  }
  return db.runTransaction(async (tx) => {
    const cur = parseMailSettings((await tx.get(MAIL_SETTINGS_REF())).data());
    const version = cur.version + 1;
    const same =
      !!cur.active &&
      cur.active.fromAddress === cfg.fromAddress &&
      cur.active.fromName === cfg.fromName &&
      cur.active.smtpUser === cfg.smtpUser &&
      cur.active.secretVersion === cfg.secretVersion;
    const previous = same ? cur.previous : (cur.active ?? null);
    tx.set(
      MAIL_SETTINGS_REF(),
      {
        active: cfg,
        previous,
        version,
        pending: null,
        lastApplied: { changeId: null, kind: "operator_init", by: "operator", at: FieldValue.serverTimestamp() },
      },
      { merge: true },
    );
    writeAudit(tx, {
      action: "mail.sender.operator_init",
      actor: "operator",
      target: "settings/mail",
      details: {
        operator: i.operator ?? null,
        version,
        fromAddress: cfg.fromAddress,
        fromName: cfg.fromName,
        smtpUser: cfg.smtpUser,
        secretVersion: cfg.secretVersion,
        clearedPendingChangeId: cur.pending?.changeId ?? null,
      },
    });
    return { version, active: cfg, previous, clearedPending: !!cur.pending };
  });
}
