// Receipt auto-read constants (design.md 6.9). Fixed in code on purpose: changing any of them changes specHash
// (6.9.3 실행 사양), so results produced under the old values are never reused.

/** Version of the consent notice text shown on the screen (6.9.1). A new text needs a new version. */
export { OCR_NOTICE_VERSION } from "../shared/constants";

/** Vertex AI endpoint (6.9.4 고정 설정): US multi-region, never global or another region. */
export const OCR_LOCATION = "us";
export const OCR_ENDPOINT_HOST = "aiplatform.us.rep.googleapis.com";

/** Version of the image preparation for the model (6.11 greyscale steps + model input fit). */
export const OCR_PREPROC_VERSION = "ocr-prep-v4"; // v2: a small, metadata-free JPEG goes as is; v4: only after a full SOI-to-EOI structure check (I2)
/** Version of the fixed response schema (6.9.4). */
export const OCR_RESPONSE_SCHEMA_VERSION = "ocr-schema-v2"; // v2 (1.17): prompt/schema may ask for transaction info; 384 tokens
/** Prompt versions the code knows (the prompt text itself is fixed inside ocrInfer). */
export const OCR_PROMPT_VERSIONS = ["ocr-prompt-v1"] as const;
export type OcrPromptVersion = (typeof OCR_PROMPT_VERSIONS)[number];

/**
 * Allowed models with unit prices (USD per 1M tokens; 6.9.4 허용 모델 목록, 6.9.9 비용). settings/ocr.model can only
 * be one of these. Adding a model needs a code change together with the cost table in ch.13.
 * NOTE: model id and prices are starting values; re-check against the official Vertex AI list before enabling.
 */
export const OCR_ALLOWED_MODELS = {
  "gemini-3.1-flash-lite": { inputUsdPerMTok: 0.25, outputUsdPerMTok: 1.5 },
} as const;
export type OcrModelId = keyof typeof OCR_ALLOWED_MODELS;
export const OCR_DEFAULT_MODEL: OcrModelId = "gemini-3.1-flash-lite";
export const isAllowedModel = (m: unknown): m is OcrModelId =>
  typeof m === "string" && Object.prototype.hasOwnProperty.call(OCR_ALLOWED_MODELS, m);

/** Code-fixed maximums for the admin limits (6.9.9). */
export const OCR_MAX_DAILY_LIMIT = 1000;
export const OCR_MAX_MONTHLY_LIMIT = 10000;
export const OCR_DEFAULT_DAILY_LIMIT = 300;
export const OCR_DEFAULT_MONTHLY_LIMIT = 3000;

export const OCR_LIMITS = {
  slotsPerRun: 3,
  /** Run lease (실행권): longer than the function time limit so a lost response never starts a parallel run. */
  leaseMs: 120_000,
  /** Absolute time limit of one suggestReceiptFields call. */
  callMs: 60_000,
  /** Reserved for the result commit when computing the ocrInfer timeout. */
  commitReserveMs: 8_000,
  inferMaxMs: 25_000,
  /** Send approval needs at least this much lease left. */
  approvalLeaseLeftMs: 30_000,
  /** ocrInfer refuses requests whose deadline is closer than this. */
  inferMinLeftMs: 10_000,
  maxRetries: 2,
  maxImageBytes: 1.5 * 1024 * 1024,
  maxTotalImageBytes: 4 * 1024 * 1024,
  maxBodyBytes: 8 * 1024 * 1024,
  maxOutputTokens: 384,
  /** Usage limits per draft (whole life), anonymous UID per day, IP per day (6.9.3 사용량 한도). */
  perDraft: 40,
  perUidDay: 60,
  perIpDay: 300,
  /** Entry limits (6.9.3 진입 한도, 6.9.1 켜기), 10-minute windows. */
  entryWindowSeconds: 600,
  entryStartUid: 30,
  entryStartIp: 120,
  entryStatusUid: 120,
  entryStatusIp: 600,
  entryConsentUid: 20,
  entryConsentIp: 100,
  /** Warm-up pings (design 6.9.3 깨우기): no Storage, no model, no usage counters. */
  entryWarmUid: 6,
  entryWarmIp: 60,
  /** One real warm-up per draft in this window; requests inside it answer {warm:true} at once (22nd review I3). */
  warmCoalesceMs: 60_000,
  /** ocrQuota docs are deleted this long after creation (6.9.8). */
  quotaRetentionDays: 40,
  /** Images decoded at the same time per instance (6.9.4 용량). */
  decodeConcurrency: 2,
} as const;

/** Doc ids under drafts/{draftId}/ocr that are not runs. */
export const OCR_CONSENT_DOC = "_consent";
export const OCR_USAGE_DOC = "_usage";
/** Last real warm-up of the draft (6.9.3 깨우기, coalescing). */
export const OCR_WARM_DOC = "_warm";

/** Run keys (runRef) issued by the server: "r_" + 48 hex chars. Phase 3 (6.9.7) checks this exact form. */
export const RUN_REF_RE = /^r_[0-9a-f]{48}$/;
