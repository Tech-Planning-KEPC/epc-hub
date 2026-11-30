// Typed callable wrapper. Every write goes through Cloud Functions (design.md 10.1).
import { httpsCallable, FunctionsError } from "firebase/functions";
import { functions } from "./firebase";
import { errorText } from "./errors";

export class ApiError extends Error {
  constructor(public code: string, public reason: string, message: string, public details?: any) {
    super(message);
  }
}

export async function call<Res = unknown, Req = unknown>(name: string, data?: Req): Promise<Res> {
  try {
    const res = await httpsCallable<Req, Res>(functions, name)(data as Req);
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
