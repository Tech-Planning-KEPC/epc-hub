// Shared setup for mail tests: jsonTransport outbox, fake secret store, base settings, event helper.
import { db, Timestamp } from "../../src/lib/firebase";
import type { MailRecipient } from "../../src/shared/types";
import type { SenderConfig } from "../../src/mail/config";
import { jsonTransportFactory, setSecretStore, setTransportFactory, type OutgoingMail, type TransportFactory } from "../../src/mail/transport";

export type Sent = OutgoingMail & { sender: SenderConfig };
export const outbox: Sent[] = [];
export const secretVersions: string[] = [];

export const ACTIVE: SenderConfig = {
  fromAddress: "tech-planning@kepc.org",
  fromName: "임마누엘장로교회 지출청구",
  smtpUser: "tech-planning@kepc.org",
  secretVersion: 1,
};

export const BASE = "https://app.example.test";

export function useJsonTransport() {
  outbox.length = 0;
  setTransportFactory(jsonTransportFactory(outbox));
}

export function useTransport(f: TransportFactory) {
  setTransportFactory(f);
}

export function useFakeSecrets() {
  secretVersions.length = 0;
  secretVersions.push("initialpassword1");
  setSecretStore({
    async access(v) {
      const s = secretVersions[v - 1];
      if (!s) throw new Error("no such version");
      return s;
    },
    async addVersion(value) {
      secretVersions.push(value);
      return secretVersions.length;
    },
  });
}

export async function seedSettings() {
  await db.doc("settings/app").set({ appBaseUrl: BASE, opsEmail: "ops@kepc.org" });
  await db.doc("settings/mail").set({ active: ACTIVE, version: 1, pending: null, previous: null });
}

let seq = 0;
export async function addEvent(ev: {
  type: string;
  to: MailRecipient[];
  cc?: MailRecipient[];
  data?: Record<string, unknown>;
  claimId?: string | null;
  paymentId?: string | null;
  id?: string;
}) {
  const id = ev.id ?? `ev${Date.now()}${seq++}`;
  await db.doc(`mailEvents/${id}`).set({
    type: ev.type,
    claimId: ev.claimId ?? null,
    paymentId: ev.paymentId ?? null,
    to: ev.to,
    cc: ev.cc ?? [],
    data: ev.data ?? {},
    dedupeKey: null,
    status: "pending",
    createdAt: Timestamp.now(),
  });
  return id;
}

export async function seedClaim(id: string, over: Record<string, unknown> = {}) {
  await db.doc(`claims/${id}`).set({
    claimNo: "2026-0042",
    status: "dept_review",
    round: 1,
    linkVersion: 2,
    committeeName: "전도위원회",
    departmentName: "새생명전도부",
    totalCents: 12345,
    paymentId: null,
    assignee: { stage: "dept", accountId: "new-life-evangelism", role: null, via: "normal", redirectedFrom: null, since: Timestamp.now() },
    currentAssigneeIds: ["new-life-evangelism"],
    viewerIds: ["new-life-evangelism"],
    ...over,
  });
}

/** Extract the #t= token from the first link in a mail body that starts with `${BASE}${path}`. */
export function tokenFrom(text: string, path: string): string | null {
  const re = new RegExp(`${BASE.replace(/[.]/g, "\\.")}${path}#t=([^\\s"<]+)`);
  const m = re.exec(text);
  return m ? decodeURIComponent(m[1]) : null;
}
