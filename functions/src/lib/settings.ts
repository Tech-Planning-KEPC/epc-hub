// settings/app (design.md 5.9) and deploy-time environment.
import { DEPOSIT, LIMITS, OPS_EMAIL_DEFAULT, TIME_ZONE } from "../shared/constants";
import { db } from "./firebase";

export interface AppSettings {
  churchName: string;
  timeZone: string;
  deposit: { firstReminderDays: number; everyDays: number; blockAfterDays: number };
  initialLoginDays: number;
  opsEmail: string;
  /** Public base URL of the web app, used to build links in mail (e.g. https://epc-claims-dev.web.app). */
  appBaseUrl: string;
}

export const APP_SETTINGS_DEFAULTS: AppSettings = {
  churchName: "임마누엘장로교회",
  timeZone: TIME_ZONE,
  deposit: { ...DEPOSIT },
  initialLoginDays: LIMITS.initialLoginDays,
  opsEmail: OPS_EMAIL_DEFAULT,
  appBaseUrl: "",
};

export async function getAppSettings(): Promise<AppSettings> {
  const snap = await db.doc("settings/app").get();
  const d = (snap.data() ?? {}) as Partial<AppSettings>;
  const projectId = process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? "";
  return {
    ...APP_SETTINGS_DEFAULTS,
    ...d,
    deposit: { ...APP_SETTINGS_DEFAULTS.deposit, ...(d.deposit ?? {}) },
    appBaseUrl: d.appBaseUrl || process.env.APP_BASE_URL || (projectId ? `https://${projectId}.web.app` : ""),
  };
}

/** Mail mode is deploy config, never data (design.md 7.2 환경 보호). Default sandbox. */
export const mailMode = (): "live" | "sandbox" => (process.env.MAIL_MODE === "live" ? "live" : "sandbox");
/** Fixed sandbox inbox (deploy config). */
export const sandboxInbox = () => process.env.MAIL_SANDBOX_TO || OPS_EMAIL_DEFAULT;
