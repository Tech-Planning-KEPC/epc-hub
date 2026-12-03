// Recipient resolution (design.md 7.3). A recipient spec on a mail event becomes zero or more addresses.
import type { MailRecipient, UserAccount } from "../shared/types";
import { db } from "../lib/firebase";
import { getAppSettings } from "../lib/settings";
import { normalizeEmail } from "./config";
import { isProcessableAccount } from "../accounts/processable";

/** Where an address came from. Account-derived addresses are rechecked before send (7.2 step 3). */
export interface AddressSource {
  kind: MailRecipient["kind"];
  accountId: string | null;
  holderRound: number | null;
}

export interface ResolvedAddress {
  address: string;
  source: AddressSource;
}

export interface Resolution {
  addresses: ResolvedAddress[];
  /** Account ids that produced no address (used for no_recipient re-expansion and 누락 기록). */
  missingAccountIds: string[];
}

async function verifiedEmailsOf(accountId: string): Promise<string[]> {
  const snap = await db.collection(`users/${accountId}/notifyEmails`).where("status", "==", "verified").get();
  return snap.docs.map((d) => normalizeEmail(String(d.get("email") ?? ""))).filter(Boolean);
}

async function getUser(accountId: string): Promise<UserAccount | null> {
  const s = await db.doc(`users/${accountId}`).get();
  return (s.data() as UserAccount | undefined) ?? null;
}

/** Active admin account ids from settings/admins (owned by accounts). Falls back to a users query. */
export async function activeAdminIds(): Promise<string[]> {
  const d = (await db.doc("settings/admins").get()).data() ?? {};
  const listed = [d.accountIds, d.active, d.activeAdmins, d.ids].find((v) => Array.isArray(v)) as string[] | undefined;
  if (listed) return listed.filter((x) => typeof x === "string");
  const q = await db.collection("users").where("accountType", "==", "admin").where("status", "==", "active").get();
  return q.docs.map((x) => x.id);
}

async function fromAccount(accountId: string, holderRound: number | null, kind: AddressSource["kind"]): Promise<ResolvedAddress[]> {
  const u = await getUser(accountId);
  if (!u || u.status !== "active") return [];
  if (holderRound != null && u.holderRound !== holderRound) return [];
  const emails = await verifiedEmailsOf(accountId);
  return emails.map((address) => ({ address, source: { kind, accountId, holderRound: u.holderRound } }));
}

/**
 * `ignoreHolderRound` is used for cc recipients: a cc goes to the position account's CURRENT holder even if the
 * account was reset since (Q21). Main recipients require the holder round recorded on the event.
 */
export async function resolveRecipients(specs: MailRecipient[], opts: { ignoreHolderRound?: boolean } = {}): Promise<Resolution> {
  const out: ResolvedAddress[] = [];
  const missing: string[] = [];
  const push = (list: ResolvedAddress[]) => {
    for (const r of list) if (!out.some((o) => o.address === r.address)) out.push(r);
  };
  for (const r of specs ?? []) {
    switch (r.kind) {
      case "account": {
        const list = await fromAccount(r.accountId, opts.ignoreHolderRound ? null : (r.holderRound ?? null), "account");
        if (list.length === 0) missing.push(r.accountId);
        push(list);
        break;
      }
      case "role": {
        // 재정부: every finance account that can process now (9.14.10 C), addresses merged (7.3).
        const q = await db.collection("users").where("accountType", "==", "finance").where("status", "==", "active").get();
        for (const d of q.docs) {
          if (!(await isProcessableAccount(d.id))) continue;
          push(await fromAccount(d.id, null, "role"));
        }
        break;
      }
      case "admins": {
        for (const id of await activeAdminIds()) {
          const u = await getUser(id);
          if (u?.accountType === "admin") push(await fromAccount(id, null, "admins"));
        }
        break;
      }
      case "ops": {
        const ops = normalizeEmail((await getAppSettings()).opsEmail || "");
        if (ops) push([{ address: ops, source: { kind: "ops", accountId: null, holderRound: null } }]);
        break;
      }
      case "claimant":
      case "address": {
        const a = normalizeEmail(r.email || "");
        if (a) push([{ address: a, source: { kind: r.kind, accountId: null, holderRound: null } }]);
        break;
      }
    }
  }
  return { addresses: out, missingAccountIds: missing };
}

/** Is `address` still a verified notify email of an active account at `holderRound` (null = any)? */
export async function stillVerified(accountId: string, holderRound: number | null, address: string): Promise<boolean> {
  const u = await getUser(accountId);
  if (!u || u.status !== "active") return false;
  if (holderRound != null && u.holderRound !== holderRound) return false;
  const emails = await verifiedEmailsOf(accountId);
  return emails.includes(address);
}
