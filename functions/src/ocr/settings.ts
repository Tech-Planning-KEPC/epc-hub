// settings/ocr (design.md 5.9, 6.9.9). Browsers never read it; ocrAvailable in claimant responses carries `enabled`
// in the implicit consent mode only (8.3.0 I4: explicit mode = not available to this build's screens).
// Leaf module (no claimant imports) so claimant/drafts.ts and revision.ts can import it without a cycle.
import type { Transaction } from "firebase-admin/firestore";
import { db } from "../lib/firebase";
import {
  OCR_DEFAULT_DAILY_LIMIT,
  OCR_DEFAULT_MODEL,
  OCR_DEFAULT_MONTHLY_LIMIT,
  OCR_PROMPT_VERSIONS,
  type OcrModelId,
} from "./constants";

/**
 * How the auto-read is consented to (6.9.1 사진 전송 안내와 동의, 1.14):
 *   implicit (default, also when missing): no per-draft switch; the one-line notice under the photo buttons is the
 *            notice. The common check skips the consent record and runs carry consentGen 0.
 *   explicit : the 1.13 flow (setOcrConsent, _consent doc, consent generations) exactly as before.
 * Operator-only (scripts/seed-settings.ts --ocr-consent-mode); the admin function refuses it.
 */
export type OcrConsentMode = "implicit" | "explicit";
export const OCR_CONSENT_MODES: readonly OcrConsentMode[] = ["implicit", "explicit"];

export interface OcrSettings {
  enabled: boolean;
  consentMode: OcrConsentMode;
  dailyLimit: number;
  monthlyLimit: number;
  model: OcrModelId | string;
  promptVersion: string;
  /** Settings generation: +1 whenever enabled/model/promptVersion/consentMode really change (same transaction). */
  generation: number;
}

/** Same values as scripts/seed-settings.ts OCR_SETTINGS_DEFAULTS (a test compares them). */
export const OCR_SETTINGS_DEFAULTS: OcrSettings = {
  enabled: false,
  consentMode: "implicit",
  dailyLimit: OCR_DEFAULT_DAILY_LIMIT,
  monthlyLimit: OCR_DEFAULT_MONTHLY_LIMIT,
  model: OCR_DEFAULT_MODEL,
  promptVersion: OCR_PROMPT_VERSIONS[0],
  generation: 1,
};

export const ocrSettingsRef = () => db.doc("settings/ocr");

/** A missing doc means "off" (the seed script creates it disabled). */
export function parseOcrSettings(d: Record<string, unknown> | undefined): OcrSettings & { exists: boolean } {
  if (!d) return { ...OCR_SETTINGS_DEFAULTS, exists: false };
  return {
    enabled: d.enabled === true,
    consentMode: d.consentMode === "explicit" ? "explicit" : "implicit",
    dailyLimit: typeof d.dailyLimit === "number" ? d.dailyLimit : OCR_DEFAULT_DAILY_LIMIT,
    monthlyLimit: typeof d.monthlyLimit === "number" ? d.monthlyLimit : OCR_DEFAULT_MONTHLY_LIMIT,
    model: typeof d.model === "string" ? d.model : OCR_DEFAULT_MODEL,
    promptVersion: typeof d.promptVersion === "string" ? d.promptVersion : OCR_PROMPT_VERSIONS[0],
    generation: typeof d.generation === "number" ? d.generation : 1,
    exists: true,
  };
}

export async function getOcrSettings() {
  return parseOcrSettings((await ocrSettingsRef().get()).data());
}

/** True unless the settings ask for the explicit consent flow (missing/unknown = implicit; 6.9.1, 1.14). */
export const implicitConsent = (s: Pick<OcrSettings, "consentMode">) => s.consentMode !== "explicit";

export async function getOcrSettingsInTx(tx: Transaction) {
  return parseOcrSettings((await tx.get(ocrSettingsRef())).data());
}

/**
 * Whether the screens of this build can use the auto-read under these settings: the feature is on AND the consent
 * mode is implicit. The 1.13 consent screen is not in this build, so in "explicit" mode the screens must not read
 * photos at all (photos are uploaded but not sent; manual entry), design 8.3.0 I4 / 6.9.1. setOcrConsent and consent
 * generations stay on the server for a later build that ships the consent screen again.
 */
export const ocrUsableByScreens = (s: Pick<OcrSettings, "enabled" | "consentMode">) => s.enabled && implicitConsent(s);

/** ocrAvailable for createDraft / startClaimRevision / getClaimForEdit / resume (6.9.1 기능 표시, 8.3.0 I4). */
export async function ocrAvailable(): Promise<boolean> {
  try {
    return ocrUsableByScreens(await getOcrSettings());
  } catch {
    return false; // never block drafting on this
  }
}

/**
 * The settings generation rule (6.9.9), shared by the admin function and the seed script: the generation goes up by
 * one only when enabled, model, promptVersion or consentMode really change; limits alone never bump it. Never goes
 * down.
 */
export function applyOcrSettingsChange(cur: OcrSettings, patch: Partial<Omit<OcrSettings, "generation">>): { next: OcrSettings; changed: string[] } {
  const next: OcrSettings = { ...cur, ...patch, generation: cur.generation };
  const changed = (["enabled", "consentMode", "dailyLimit", "monthlyLimit", "model", "promptVersion"] as const).filter((k) => next[k] !== cur[k]);
  if (changed.some((k) => k !== "dailyLimit" && k !== "monthlyLimit")) next.generation = cur.generation + 1;
  return { next, changed };
}
