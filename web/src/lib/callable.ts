// Typed callable wrapper. Every write goes through Cloud Functions (design.md 10.1).
import { httpsCallable, FunctionsError, type Functions } from "firebase/functions";
import { errorText } from "./errors";

export class ApiError extends Error {
  constructor(public code: string, public reason: string, message: string, public details?: any) {
    super(message);
  }
}

/**
 * The callable SDK encodes `undefined` as `null`, which `.optional()` server schemas reject (e.g. sendPayment
 * `memo: undefined` failed with invalid-argument). Drop undefined object fields so "not given" stays absent.
 */
function dropUndefined(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropUndefined);
  if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, dropUndefined(x)]));
  }
  return v;
}

export async function callOn<Res = unknown, Req = unknown>(functions: Functions, name: string, data?: Req): Promise<Res> {
  try {
    const res = await httpsCallable<Req, Res>(functions, name)(dropUndefined(data) as Req);
    return res.data;
  } catch (e) {
    if (e instanceof FunctionsError) {
      const details = (e.details ?? {}) as { reason?: string };
      const reason = details.reason ?? e.code;
      throw new ApiError(e.code, reason, errorText(reason, e.message), details);
    }
    throw e;
  }
}
