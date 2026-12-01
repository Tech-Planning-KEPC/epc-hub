// Operator-only change of the OCR model / prompt version (design.md 6.9.9: "모델은 운영자가 설정 스크립트로 바꾼다")
// and of the consent mode (6.9.1, 1.14: implicit | explicit).
// Used by scripts/seed-settings.ts --ocr-model / --ocr-prompt-version / --ocr-consent-mode (it loads the compiled
// module). The admin function (adminUpdateOcrSettings) refuses these fields. Same generation rule as the admin function
// (applyOcrSettingsChange: +1 only on a real change, never down), in one transaction with an audit record.
import { db, Timestamp } from "../lib/firebase";
import { writeAudit } from "../lib/audit";
import { OCR_ALLOWED_MODELS, OCR_PROMPT_VERSIONS, isAllowedModel } from "./constants";
import { OCR_CONSENT_MODES, applyOcrSettingsChange, getOcrSettingsInTx, ocrSettingsRef, type OcrConsentMode, type OcrSettings } from "./settings";

export interface OperatorOcrChange {
  model?: string;
  promptVersion?: string;
  consentMode?: string;
  /** Who ran it (audit). */
  operator: string;
  dryRun?: boolean;
}

const view = (s: OcrSettings) => ({
  enabled: s.enabled,
  consentMode: s.consentMode,
  dailyLimit: s.dailyLimit,
  monthlyLimit: s.monthlyLimit,
  model: s.model,
  promptVersion: s.promptVersion,
  generation: s.generation,
});

/** Validate, then apply in a transaction. Throws a plain Error for bad input or a missing settings doc. */
export async function operatorSetOcrModel(i: OperatorOcrChange): Promise<{ changed: string[]; before: ReturnType<typeof view>; after: ReturnType<typeof view> }> {
  if (i.model === undefined && i.promptVersion === undefined && i.consentMode === undefined) {
    throw new Error("give --ocr-model, --ocr-prompt-version and/or --ocr-consent-mode");
  }
  if (i.consentMode !== undefined && !(OCR_CONSENT_MODES as readonly string[]).includes(i.consentMode)) {
    throw new Error(`unknown consent mode: ${i.consentMode} (known: ${OCR_CONSENT_MODES.join(", ")})`);
  }
  if (i.model !== undefined && !isAllowedModel(i.model)) throw new Error(`model not allowed: ${i.model} (allowed: ${Object.keys(OCR_ALLOWED_MODELS).join(", ")})`);
  if (i.promptVersion !== undefined && !(OCR_PROMPT_VERSIONS as readonly string[]).includes(i.promptVersion)) {
    throw new Error(`unknown prompt version: ${i.promptVersion} (known: ${OCR_PROMPT_VERSIONS.join(", ")})`);
  }
  if (!i.operator) throw new Error("operator is required (audit)");
  return db.runTransaction(async (tx) => {
    const cur = await getOcrSettingsInTx(tx);
    if (!cur.exists) throw new Error("settings/ocr is missing: run the seed first (without --dry-run)");
    const patch: Partial<OcrSettings> = {};
    if (i.model !== undefined) patch.model = i.model;
    if (i.promptVersion !== undefined) patch.promptVersion = i.promptVersion;
    if (i.consentMode !== undefined) patch.consentMode = i.consentMode as OcrConsentMode;
    const { next, changed } = applyOcrSettingsChange(cur, patch);
    if (!changed.length || i.dryRun) return { changed, before: view(cur), after: view(next) };
    tx.set(ocrSettingsRef(), { ...view(next), updatedAt: Timestamp.now(), updatedBy: { operator: i.operator } }, { merge: true });
    writeAudit(tx, {
      action: "ocr.settings.operator",
      actor: "operator",
      target: "settings/ocr",
      details: { operator: i.operator, changed, before: view(cur), after: view(next) },
    });
    return { changed, before: view(cur), after: view(next) };
  });
}
