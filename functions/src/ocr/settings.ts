// settings/ocr (design.md 5.9, 6.9.9). Browsers never read it; ocrAvailable in claimant responses carries `enabled`.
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

export interface OcrSettings {
  enabled: boolean;
  dailyLimit: number;
  monthlyLimit: number;
  model: OcrModelId | string;
  promptVersion: string;
  /** Settings generation: +1 whenever enabled/model/promptVersion really change (same transaction). */
  generation: number;
}

/** Same values as scripts/seed-settings.ts OCR_SETTINGS_DEFAULTS (a test compares them). */
export const OCR_SETTINGS_DEFAULTS: OcrSettings = {
  enabled: false,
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

export async function getOcrSettingsInTx(tx: Transaction) {
  return parseOcrSettings((await tx.get(ocrSettingsRef())).data());
}

/** ocrAvailable for createDraft / startClaimRevision / getClaimForEdit / resume (6.9.1 기능 표시). */
export async function ocrAvailable(): Promise<boolean> {
  try {
    return (await getOcrSettings()).enabled;
  } catch {
    return false; // never block drafting on this
  }
}

/**
 * The settings generation rule (6.9.9), shared by the admin function and the seed script: the generation goes up by
 * one only when enabled, model or promptVersion really change; limits alone never bump it. Never goes down.
 */
export function applyOcrSettingsChange(cur: OcrSettings, patch: Partial<Omit<OcrSettings, "generation">>): { next: OcrSettings; changed: string[] } {
  const next: OcrSettings = { ...cur, ...patch, generation: cur.generation };
  const changed = (["enabled", "dailyLimit", "monthlyLimit", "model", "promptVersion"] as const).filter((k) => next[k] !== cur[k]);
  if (changed.some((k) => k === "enabled" || k === "model" || k === "promptVersion")) next.generation = cur.generation + 1;
  return { next, changed };
}
