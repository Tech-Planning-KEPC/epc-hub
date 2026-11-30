// settings/mail (design.md 5.9, 7.2 "Google Workspace 발송", "관리자의 발송 설정 변경").
import { MAIL_ALLOWED_DOMAIN } from "../shared/constants";
import { db } from "../lib/firebase";

/** One sending identity: from address/name, SMTP login, and the approved numeric secret version. */
export interface SenderConfig {
  fromAddress: string;
  fromName: string;
  smtpUser: string;
  /** Numeric version of the GMAIL_APP_PASSWORD secret (never "latest", 7.2). */
  secretVersion: number;
}

export interface PendingSenderChange {
  changeId: string;
  kind: "change" | "revert";
  requestedBy: { accountId: string; authUid: string };
  /** settings/mail.version at request time; apply only if still equal (7.2 확인). */
  baseVersion: number;
  config: SenderConfig;
  requestedAt: FirebaseFirestore.Timestamp | FirebaseFirestore.FieldValue;
  /** Result of the test mail sent with this pending config: queued -> sent | failed. */
  testStatus: "queued" | "sent" | "failed";
}

export interface MailSettings {
  active: SenderConfig | null;
  version: number;
  pending: PendingSenderChange | null;
  previous: SenderConfig | null;
}

export const MAIL_SETTINGS_REF = () => db.doc("settings/mail");

export function parseMailSettings(d: FirebaseFirestore.DocumentData | undefined): MailSettings {
  return {
    active: (d?.active as SenderConfig | undefined) ?? null,
    version: typeof d?.version === "number" ? d.version : 0,
    pending: (d?.pending as PendingSenderChange | undefined) ?? null,
    previous: (d?.previous as SenderConfig | undefined) ?? null,
  };
}

export async function getMailSettings(): Promise<MailSettings> {
  return parseMailSettings((await MAIL_SETTINGS_REF().get()).data());
}

export const normalizeEmail = (s: string) => s.trim().toLowerCase();

/** Church Workspace domain only (mailbox or its registered send-as alias, 7.2 허용 범위). */
export function isAllowedSenderAddress(addr: string): boolean {
  const a = normalizeEmail(addr);
  const m = /^[a-z0-9._%+-]+@([a-z0-9.-]+)$/.exec(a);
  return !!m && m[1] === MAIL_ALLOWED_DOMAIN;
}

export function isValidSenderConfig(c: SenderConfig | null | undefined): c is SenderConfig {
  return (
    !!c &&
    isAllowedSenderAddress(c.fromAddress) &&
    isAllowedSenderAddress(c.smtpUser) &&
    Number.isSafeInteger(c.secretVersion) &&
    c.secretVersion > 0
  );
}
