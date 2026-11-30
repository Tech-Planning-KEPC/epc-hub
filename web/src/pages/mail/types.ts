// Response shapes of the mail module's callables (functions/src/mail/senderAdmin.ts, jobsAdmin.ts).
export interface SenderConfig {
  fromAddress: string;
  fromName: string;
  smtpUser: string;
  secretVersion: number;
}

export interface MailSettingsView {
  mode: "live" | "sandbox";
  active: SenderConfig | null;
  version: number;
  previous: SenderConfig | null;
  pending: {
    changeId: string;
    kind: "change" | "revert";
    config: SenderConfig;
    baseVersion: number;
    testStatus: "queued" | "sent" | "failed";
    requestedBy: string;
    requestedAtMs: number | null;
    mine: boolean;
  } | null;
  todaySent: number;
  tokenCheck?: string;
}

export interface MailJobRow {
  id: string;
  type: string;
  address: string;
  role: "to" | "cc";
  status: string;
  attempts: number;
  lastError: string | null;
  claimId: string | null;
  updatedAtMs: number | null;
  nextAttemptAtMs: number | null;
}

export const fmtTime = (ms: number | null) =>
  ms ? new Date(ms).toLocaleString("ko-KR", { timeZone: "America/Los_Angeles", dateStyle: "short", timeStyle: "short" }) : "-";
