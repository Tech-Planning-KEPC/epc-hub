// Korean texts for claimant-module reason codes (functions/src/claimant). Imported by routes.tsx.
// The texts live in i18n/ko.ts ("err.<reason>", with English in en.ts, design 8.3.7); this registers the Korean
// ones as the ApiError messages, as before.
import { registerErrorTexts } from "../../lib/errors";
import { tKo, type MsgKey } from "../../i18n";

const REASONS = [
  "anonymous_required", "draft_not_found", "draft_not_owned", "draft_expired",
  "draft_replaced", "draft_submitted", "draft_wrong_kind", "draft_changed",
  "submit_in_progress", "submit_lock_lost", "submit_rate_limited", "email_invalid",
  "email_not_verified", "email_code_rate_limited", "code_required", "code_not_requested",
  "code_expired", "code_wrong", "code_attempts_exceeded", "device_not_recognized",
  "device_not_allowed", "device_verification_lost", "verification_expired", "prefill_rate_limited",
  "reverify_required", "file_too_large", "too_many_files", "draft_bytes_exceeded",
  "slot_not_found", "upload_missing", "file_empty", "file_type_not_allowed",
  "heic_unsupported", "image_unreadable", "image_too_large", "pdf_unreadable",
  "pdf_too_many_pages", "file_timeout", "file_not_kept", "file_not_in_claim",
  "form_invalid", "claimant_blocked", "department_closed", "item_unavailable",
  "link_invalid", "link_revoked", "link_expired", "link_round_mismatch",
  "claim_not_found", "claim_not_rejected", "revision_limit_reached", "revision_stale",
  "revision_replaced", "draft_not_for_claim", "receipt_url_unavailable", "file_not_found",
  "token_required", "ocr_slot_unavailable", "ocr_pdf_unsupported", "ocr_retry_not_allowed",
  "ocr_duplicate_slot", "ocr_internal",
] as const;

registerErrorTexts(Object.fromEntries(REASONS.map((r) => [r, tKo(`err.${r}` as MsgKey)])));
