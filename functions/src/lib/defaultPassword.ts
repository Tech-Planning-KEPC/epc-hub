// Default password (design 9.14.2 기본 비밀번호, 9.14.10 H): the value lives ONLY in Secret Manager secret
// ACCOUNT_DEFAULT_PASSWORD; Firestore settings/accounts keeps just the pinned version number and who/when changed it.
//
// - Read: getDefaultPassword() reads the version pinned in settings/accounts.defaultPasswordVersion (missing = 1, the
//   version the install script adds). A bulk "reset to default" pins the version at its start (9.14.10 H) and passes
//   it to getDefaultPassword(version).
// - Change: setDefaultPassword() adds a new secret version, pins it in settings/accounts (only if newer than the pinned
//   one) and then disables the previous version (best effort; failure is reported, never thrown after the pin moved).
// - The value is never logged, audited, stored in Firestore (production), returned in errors, or cached.
//
// Not a `defineSecret` binding: Firebase pins a deploy to one version and cannot read an arbitrary one, so the value is
// read through the Secret Manager API by explicit version (same pattern as mail/transport.ts GMAIL_APP_PASSWORD).
// Runtime service account permissions on THIS secret only: secretmanager.versions.access (roles/secretmanager.
// secretAccessor), secretmanager.versions.add and secretmanager.versions.disable (roles/secretmanager.
// secretVersionManager, or secretVersionAdder if old versions are disabled by hand).
//
// Offline (Firestore emulator AND a demo-* project: unit tests via scripts/emu-test.sh, E2E emulators): an emulator
// store replaces Secret Manager. Version 1 = env ACCOUNT_DEFAULT_PASSWORD or "epc123"; added versions are kept in the
// emulator Firestore doc emulatorSecrets/ACCOUNT_DEFAULT_PASSWORD so every function worker sees them.
import type { Transaction } from "firebase-admin/firestore";
import { db, FieldValue } from "./firebase";
import { currentProjectId } from "./env";

export const DEFAULT_PASSWORD_SECRET = "ACCOUNT_DEFAULT_PASSWORD";
/** Version the install script creates; used when settings/accounts has no pinned version yet. */
export const DEFAULT_PASSWORD_INITIAL_VERSION = 1;
/** Offline fallback value only (emulators). Production reads Secret Manager. */
const OFFLINE_DEFAULT = "epc123";
export const DEFAULT_PASSWORD_MIN_LENGTH = 6;
export const DEFAULT_PASSWORD_MAX_LENGTH = 128;

/** settings/accounts (9.14.2). Holds no secret value. */
export interface AccountsSettings {
  defaultPasswordVersion?: number;
  defaultPasswordChangedAt?: unknown;
  defaultPasswordChangedBy?: { accountId: string; authUid: string } | null;
}
export const accountsSettingsRef = () => db.doc("settings/accounts");

export interface DefaultPasswordStore {
  /** Value of an exact numeric version. Throws if missing/disabled. */
  access(version: number): Promise<string>;
  /** Adds a version; returns its number. */
  addVersion(value: string): Promise<number>;
  /** Disables a version (no throw if already disabled). */
  disableVersion(version: number): Promise<void>;
}

const validVersion = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

function secretManagerStore(): DefaultPasswordStore {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SecretManagerServiceClient } = require("@google-cloud/secret-manager") as typeof import("@google-cloud/secret-manager");
  let client: InstanceType<typeof SecretManagerServiceClient> | null = null;
  const c = () => (client ??= new SecretManagerServiceClient());
  const parent = () => `projects/${currentProjectId()}/secrets/${DEFAULT_PASSWORD_SECRET}`;
  return {
    async access(version) {
      if (!validVersion(version)) throw new Error("invalid secret version");
      const [res] = await c().accessSecretVersion({ name: `${parent()}/versions/${version}` });
      const data = res.payload?.data;
      const s = typeof data === "string" ? data : data ? Buffer.from(data).toString("utf8") : "";
      if (!s) throw new Error("empty secret");
      return s;
    },
    async addVersion(value) {
      const [v] = await c().addSecretVersion({ parent: parent(), payload: { data: Buffer.from(value, "utf8") } });
      const n = Number(String(v.name ?? "").split("/").pop());
      if (!validVersion(n)) throw new Error("secret version number missing");
      return n;
    },
    async disableVersion(version) {
      if (!validVersion(version)) return;
      await c().disableSecretVersion({ name: `${parent()}/versions/${version}` });
    },
  };
}

/** True only for the emulators of a demo-* project (never a real project, even with an emulator host set). */
export function isOfflineEmulator(): boolean {
  const emu = !!process.env.FIRESTORE_EMULATOR_HOST || process.env.FUNCTIONS_EMULATOR === "true";
  return emu && currentProjectId().startsWith("demo-");
}

const emuDoc = () => db.doc(`emulatorSecrets/${DEFAULT_PASSWORD_SECRET}`);
interface EmuSecretDoc {
  versions: Record<string, string>;
  disabled: number[];
  next: number;
}

function emulatorStore(): DefaultPasswordStore {
  const initial = () => process.env.ACCOUNT_DEFAULT_PASSWORD || OFFLINE_DEFAULT;
  const read = async (tx?: Transaction): Promise<EmuSecretDoc> => {
    const s = tx ? await tx.get(emuDoc()) : await emuDoc().get();
    const d = s.data() as EmuSecretDoc | undefined;
    return d ?? { versions: { "1": initial() }, disabled: [], next: 2 };
  };
  return {
    async access(version) {
      if (!validVersion(version)) throw new Error("invalid secret version");
      const d = await read();
      const v = d.versions[String(version)];
      if (!v || d.disabled.includes(version)) throw new Error("secret version not available");
      return v;
    },
    async addVersion(value) {
      return db.runTransaction(async (tx) => {
        const d = await read(tx);
        const n = d.next;
        tx.set(emuDoc(), { versions: { ...d.versions, [String(n)]: value }, disabled: d.disabled, next: n + 1 });
        return n;
      });
    },
    async disableVersion(version) {
      await db.runTransaction(async (tx) => {
        const d = await read(tx);
        if (!d.disabled.includes(version)) tx.set(emuDoc(), { ...d, disabled: [...d.disabled, version] });
      });
    },
  };
}

let store: DefaultPasswordStore | null = null;
const getStore = (): DefaultPasswordStore => (store ??= isOfflineEmulator() ? emulatorStore() : secretManagerStore());

/** Test hook: inject a store (null = choose again: emulator store offline, Secret Manager otherwise). */
export function setDefaultPasswordStore(s: DefaultPasswordStore | null) {
  store = s;
}

/** Pinned version (settings/accounts.defaultPasswordVersion; missing/invalid = 1). In a tx when given (read only). */
export async function readDefaultPasswordVersion(tx?: Transaction): Promise<number> {
  const s = tx ? await tx.get(accountsSettingsRef()) : await accountsSettingsRef().get();
  const v = (s.data() as AccountsSettings | undefined)?.defaultPasswordVersion;
  return validVersion(v) ? v : DEFAULT_PASSWORD_INITIAL_VERSION;
}

/**
 * Current default password (or the given pinned version). The value must not be logged or stored; callers use it to
 * create the login (adminSetPasswords default mode) or show it once to an admin (adminGetDefaultPassword, no-store).
 */
export async function getDefaultPassword(version?: number): Promise<{ version: number; value: string }> {
  const v = version ?? (await readDefaultPasswordVersion());
  if (!validVersion(v)) throw new Error("invalid default password version");
  return { version: v, value: await getStore().access(v) };
}

/** 9.14.2: a new default password only needs 6+ characters (no blocklist: it is a must-change temporary value). */
export function defaultPasswordProblem(value: unknown): string | null {
  if (typeof value !== "string" || value.length < DEFAULT_PASSWORD_MIN_LENGTH) return "password_too_short";
  if (value.length > DEFAULT_PASSWORD_MAX_LENGTH) return "password_too_long";
  if (value.trim() !== value) return "password_whitespace";
  return null;
}

/** True when `pw` equals the current default password (new passwords must differ from it, 9.14.4 / 9.14.8). */
export async function isCurrentDefaultPassword(pw: string): Promise<boolean> {
  const { value } = await getDefaultPassword();
  return pw === value;
}

export interface SetDefaultPasswordResult {
  version: number;
  previousVersion: number;
  /** false when disabling the previous version failed (the new one is pinned anyway; retry by hand). */
  previousDisabled: boolean;
}

/**
 * Change the default password: add a secret version, pin it in settings/accounts (with who/when), then disable the
 * previous pinned version. If another admin pinned a newer version meanwhile, ours is not pinned and is disabled
 * instead (the newer one wins). The caller checks permission/reauth and writes the audit log (version only).
 */
export async function setDefaultPassword(value: string, by: { accountId: string; authUid: string }): Promise<SetDefaultPasswordResult> {
  const problem = defaultPasswordProblem(value);
  if (problem) throw new Error(problem);
  const st = getStore();
  const version = await st.addVersion(value);
  const pin = await db.runTransaction(async (tx) => {
    const current = await readDefaultPasswordVersion(tx);
    if (version <= current) return { pinned: false, previous: current };
    tx.set(
      accountsSettingsRef(),
      { defaultPasswordVersion: version, defaultPasswordChangedAt: FieldValue.serverTimestamp(), defaultPasswordChangedBy: { accountId: by.accountId, authUid: by.authUid } },
      { merge: true },
    );
    return { pinned: true, previous: current };
  });
  const toDisable = pin.pinned ? pin.previous : version;
  let previousDisabled = true;
  try {
    await st.disableVersion(toDisable);
  } catch {
    previousDisabled = false; // never include the error text: it could echo request data
  }
  if (!pin.pinned) throw new Error("default_password_changed_concurrently");
  return { version, previousVersion: pin.previous, previousDisabled };
}
