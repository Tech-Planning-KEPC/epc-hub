// Error helpers. Callables throw HttpsError; `reason` is a stable machine code the web maps to Korean text.
import { HttpsError, type FunctionsErrorCode } from "firebase-functions/v2/https";

export function fail(code: FunctionsErrorCode, reason: string, message?: string, details?: Record<string, unknown>): never {
  throw new HttpsError(code, message ?? reason, { reason, ...(details ?? {}) });
}

export function denied(reason = "permission_denied", message?: string): never {
  return fail("permission-denied", reason, message);
}
export function invalid(reason = "invalid_argument", message?: string, details?: Record<string, unknown>): never {
  return fail("invalid-argument", reason, message, details);
}
export function precondition(reason: string, message?: string, details?: Record<string, unknown>): never {
  return fail("failed-precondition", reason, message, details);
}
export function notFound(reason = "not_found", message?: string): never {
  return fail("not-found", reason, message);
}
export function tooMany(reason = "rate_limited", message?: string): never {
  return fail("resource-exhausted", reason, message);
}
