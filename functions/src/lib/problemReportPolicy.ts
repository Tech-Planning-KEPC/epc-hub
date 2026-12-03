import type { CallableRequest } from "firebase-functions/v2/https";
import { currentProjectId } from "./env";
import { denied } from "./errors";
import { isAllowedSenderAddress, normalizeEmail } from "../mail/config";

const production = () => currentProjectId() === "epc-claims-prod";

export function requireReportAppCheck(req: CallableRequest<unknown>) {
  if (production() && !req.app) denied("app_check_required");
}

export function problemReportDestination(settings: FirebaseFirestore.DocumentData | undefined) {
  const value = production() ? settings?.problemReportTo : process.env.MAIL_SANDBOX_TO;
  if (typeof value !== "string" || !isAllowedSenderAddress(value)) return null;
  return { address: normalizeEmail(value), version: Number(settings?.problemReportVersion ?? 0) || 0 };
}
