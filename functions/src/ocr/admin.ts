// adminUpdateOcrSettings / adminGetOcrSettings (design.md 6.9.9, 11장 자동 읽기 설정). Admin + TOTP (requireStaff) +
// recent sign-in for changes, audit record in the same transaction. Limits cannot exceed the code-fixed maximums.
// The settings generation goes up by one only when enabled really changes (same transaction). The model and prompt
// version are operator-only (settings script, ocr/operator.ts); this function refuses them. So is consentMode (1.14):
// the admin view does not carry it and a change here never touches it.
import { z } from "zod";
import { Timestamp, db } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { actorOf, recheckStaffInTx, requireStaff } from "../lib/session";
import { invalid } from "../lib/errors";
import { writeAudit } from "../lib/audit";
import { REAUTH_SECONDS } from "../accounts/registration";
import { OCR_ALLOWED_MODELS, OCR_MAX_DAILY_LIMIT, OCR_MAX_MONTHLY_LIMIT, OCR_PROMPT_VERSIONS } from "./constants";
import { applyOcrSettingsChange, getOcrSettings, getOcrSettingsInTx, ocrSettingsRef, type OcrSettings } from "./settings";
import { churchUsage } from "./quota";
import { recentOcrStats } from "./stats";

const view = (s: OcrSettings) => ({
  enabled: s.enabled,
  dailyLimit: s.dailyLimit,
  monthlyLimit: s.monthlyLimit,
  model: s.model,
  promptVersion: s.promptVersion,
  generation: s.generation,
});

const limits = () => ({
  maxDailyLimit: OCR_MAX_DAILY_LIMIT,
  maxMonthlyLimit: OCR_MAX_MONTHLY_LIMIT,
  models: Object.keys(OCR_ALLOWED_MODELS),
  promptVersions: [...OCR_PROMPT_VERSIONS],
});

export const adminGetOcrSettingsDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  await requireStaff(req, { types: ["admin"] });
  // 6.9.7 제출값 일치율 per Pacific month (counts only; never blocks the settings view).
  const [s, usage, matchStats] = await Promise.all([getOcrSettings(), churchUsage(), recentOcrStats(Date.now()).catch(() => [])]);
  return { settings: view(s), exists: s.exists, usage, matchStats, ...limits() };
});

// model / promptVersion stay in the schema only to be refused explicitly (not silently dropped): 6.9.9 has the
// operator change them with the settings script (scripts/seed-settings.ts --ocr-model / --ocr-prompt-version).
const schema = z.object({
  enabled: z.boolean().optional(),
  dailyLimit: z.number().int().min(0).optional(),
  monthlyLimit: z.number().int().min(0).optional(),
  model: z.string().max(100).optional(),
  promptVersion: z.string().max(60).optional(),
  consentMode: z.string().max(20).optional(),
});

export const adminUpdateOcrSettingsDef = defineCallable({ schema }, async (data, req) => {
  const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
  if (data.dailyLimit !== undefined && data.dailyLimit > OCR_MAX_DAILY_LIMIT) invalid("ocr_daily_limit_too_high");
  if (data.monthlyLimit !== undefined && data.monthlyLimit > OCR_MAX_MONTHLY_LIMIT) invalid("ocr_monthly_limit_too_high");
  if (data.model !== undefined || data.promptVersion !== undefined) invalid("ocr_model_operator_only");
  if (data.consentMode !== undefined) invalid("ocr_consent_mode_operator_only");
  return db.runTransaction(async (tx) => {
    const me = await recheckStaffInTx(tx, s);
    const cur = await getOcrSettingsInTx(tx);
    const { enabled, dailyLimit, monthlyLimit } = data;
    const patch = Object.fromEntries(Object.entries({ enabled, dailyLimit, monthlyLimit }).filter(([, v]) => v !== undefined)) as Partial<OcrSettings>;
    const { next, changed } = applyOcrSettingsChange(cur, patch);
    if (!changed.length && cur.exists) return { settings: view(cur), changed: [], generation: cur.generation };
    const actor = actorOf(s, me);
    tx.set(ocrSettingsRef(), { ...view(next), updatedAt: Timestamp.now(), updatedBy: { accountId: actor.accountId, authUid: actor.authUid } }, { merge: true });
    writeAudit(tx, {
      action: "ocr.settings",
      actor: { accountId: actor.accountId, authUid: actor.authUid },
      target: "settings/ocr",
      details: { changed, before: view(cur), after: view(next) },
    });
    return { settings: view(next), changed, generation: next.generation };
  });
});
