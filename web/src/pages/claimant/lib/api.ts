import { callOn } from "../../../lib/callable";
import { claimantClient, ensureAnonymous, requireCurrentClaimant } from "./firebase";

export { ApiError } from "../../../lib/callable";

const publicCalls = new Set(["getPublicCodes", "getMyClaim", "getDepositInfo", "confirmDeposit", "forgetDevice"]);

function isPublicCall(name: string, data: unknown): boolean {
  return publicCalls.has(name) || (
    name === "getMyReceiptUrl" && !!data && typeof data === "object" && "token" in data && typeof data.token === "string"
  );
}

export async function call<Res = unknown, Req = unknown>(name: string, data?: Req): Promise<Res> {
  const { functions } = claimantClient();
  if (isPublicCall(name, data)) return callOn<Res, Req>(functions, name, data);

  const uid = await ensureAnonymous();
  requireCurrentClaimant(uid);
  const result = await callOn<Res, Req>(functions, name, data);
  requireCurrentClaimant(uid);
  return result;
}
