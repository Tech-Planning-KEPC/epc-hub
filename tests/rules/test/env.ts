// Shared test environment for Firestore/Storage rules (design.md 10.2, 10.3, 14).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { initializeTestEnvironment, type RulesTestEnvironment, type TokenOptions } from "@firebase/rules-unit-testing";

const root = fileURLToPath(new URL("../../../", import.meta.url));

function hostPort(envName: string) {
  const v = process.env[envName];
  if (!v) throw new Error(`${envName} is not set: run through scripts/emu-test.sh <slot>`);
  const i = v.lastIndexOf(":");
  return { host: v.slice(0, i), port: Number(v.slice(i + 1)) };
}

/** The dev rule set exactly as scripts/deploy.sh builds it (design 9.10.1 B). */
export const DEV_RULES_MARKER = "/*DEV_ADMIN_MFA_OFF*/";
export const DEV_RULES_EXCEPTION = "|| acct().get('mfa', '') == 'off'";
export const prodFirestoreRules = () => readFileSync(root + "firestore.rules", "utf8");
export const devFirestoreRules = () => prodFirestoreRules().replace(DEV_RULES_MARKER, DEV_RULES_EXCEPTION);

/** `projectSuffix` gives a separate emulator project, so another rule set can load without clashing. */
export async function makeEnv(opts: { firestoreRules?: string; projectSuffix?: string } = {}): Promise<RulesTestEnvironment> {
  const base = process.env.GCLOUD_PROJECT;
  if (!base) throw new Error("GCLOUD_PROJECT is not set");
  const projectId = base + (opts.projectSuffix ?? "");
  return initializeTestEnvironment({
    projectId,
    firestore: { ...hostPort("FIRESTORE_EMULATOR_HOST"), rules: opts.firestoreRules ?? prodFirestoreRules() },
    storage: { ...hostPort("FIREBASE_STORAGE_EMULATOR_HOST"), rules: readFileSync(root + "storage.rules", "utf8") },
  });
}

export const nowSec = () => Math.floor(Date.now() / 1000);

export interface StaffTokenOpts {
  authTime?: number; // seconds
  email?: string | null; // null = no email claim
  provider?: string;
  totp?: boolean;
}

/** Token options for a position-account login (`{uid}@accounts.invalid`, password provider). */
export function staffTokenOpts(uid: string, o: StaffTokenOpts = {}): TokenOptions {
  const authTime = o.authTime ?? nowSec() - 60;
  const firebase: Record<string, unknown> = { sign_in_provider: o.provider ?? "password", identities: {} };
  if (o.totp) firebase.sign_in_second_factor = "totp";
  const tok: Record<string, unknown> = { iat: authTime, auth_time: authTime, firebase };
  const email = o.email === undefined ? `${uid}@accounts.invalid` : o.email;
  if (email !== null) tok.email = email;
  return tok as TokenOptions;
}

export const anonTokenOpts = (): TokenOptions => ({ firebase: { sign_in_provider: "anonymous", identities: {} } });
