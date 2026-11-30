// SMTP transport and the Gmail app-password secret (design.md 7.2 연결 방식, 비밀값 읽는 방식).
// Both are injectable so tests use nodemailer's jsonTransport and never touch the network or Secret Manager.
import nodemailer from "nodemailer";
import type { SenderConfig } from "./config";

export const GMAIL_SECRET = "GMAIL_APP_PASSWORD";

export interface OutgoingMail {
  from: { name: string; address: string };
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface SendResult {
  messageId: string | null;
}

export interface MailTransport {
  send(mail: OutgoingMail): Promise<SendResult>;
}

/** Builds a transport for one sender config. The default reads the app password per send (no caching). */
export type TransportFactory = (cfg: SenderConfig) => Promise<MailTransport>;

export interface SecretStore {
  /** Read GMAIL_APP_PASSWORD at an exact numeric version. */
  access(version: number): Promise<string>;
  /** Add a new version and return its number. */
  addVersion(value: string): Promise<number>;
}

const projectId = () => process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? "";

function secretManagerStore(): SecretStore {
  // Lazy import: the client library is heavy and unused in tests.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SecretManagerServiceClient } = require("@google-cloud/secret-manager") as typeof import("@google-cloud/secret-manager");
  let client: InstanceType<typeof SecretManagerServiceClient> | null = null;
  const c = () => (client ??= new SecretManagerServiceClient());
  const parent = () => `projects/${projectId()}/secrets/${GMAIL_SECRET}`;
  return {
    async access(version) {
      if (!Number.isSafeInteger(version) || version <= 0) throw new Error("invalid secret version");
      const [res] = await c().accessSecretVersion({ name: `${parent()}/versions/${version}` });
      const data = res.payload?.data;
      const s = typeof data === "string" ? data : data ? Buffer.from(data).toString("utf8") : "";
      if (!s) throw new Error("empty secret");
      return s.trim();
    },
    async addVersion(value) {
      const [v] = await c().addSecretVersion({ parent: parent(), payload: { data: Buffer.from(value, "utf8") } });
      const n = Number(String(v.name ?? "").split("/").pop());
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error("secret version number missing");
      return n;
    },
  };
}

let secretStore: SecretStore | null = null;
export const getSecretStore = (): SecretStore => (secretStore ??= secretManagerStore());

const gmailFactory: TransportFactory = async (cfg) => {
  const pass = await getSecretStore().access(cfg.secretVersion);
  const t = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user: cfg.smtpUser, pass },
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 40_000,
  });
  return {
    async send(m) {
      try {
        const info = await t.sendMail(m);
        return { messageId: info.messageId ?? null };
      } finally {
        t.close();
      }
    },
  };
};

let factory: TransportFactory = gmailFactory;
export const getTransportFactory = () => factory;

/** Test hooks. Pass null to restore the defaults. */
export function setTransportFactory(f: TransportFactory | null) {
  factory = f ?? gmailFactory;
}
export function setSecretStore(s: SecretStore | null) {
  secretStore = s;
}

/** nodemailer jsonTransport (no network) that records what would have been sent. For tests. */
export function jsonTransportFactory(outbox: (OutgoingMail & { sender: SenderConfig })[]): TransportFactory {
  return async (cfg) => {
    const t = nodemailer.createTransport({ jsonTransport: true });
    return {
      async send(m) {
        const info = await t.sendMail(m);
        outbox.push({ ...m, sender: cfg });
        return { messageId: info.messageId ?? null };
      },
    };
  };
}
