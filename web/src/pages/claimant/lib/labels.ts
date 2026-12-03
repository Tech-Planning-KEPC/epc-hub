// Labels for claim stages and timeline events on claimant screens (texts in i18n ko.ts / en.ts).
import { formatDateTime, tKo, type MsgKey, type TFunc } from "../../../i18n";

const STAGE_KEY: Record<string, MsgKey> = { dept: "stage.dept", chair: "stage.chair", finance: "stage.finance" };

/** Approval stage name ("부장", "위원장", "재정부"); "" for an unknown stage. */
export const stageText = (stage: string | null | undefined, t: TFunc = tKo) => (stage && STAGE_KEY[stage] ? t(STAGE_KEY[stage]) : "");

const EVENT_KEY: Record<string, MsgKey> = {
  submitted: "evt.submitted",
  resubmitted: "evt.resubmitted",
  approved: "evt.approved",
  rejected: "evt.rejected",
  cancelled: "evt.cancelled",
  restored: "evt.restored",
  redirected: "evt.reassigned",
  reassigned: "evt.reassigned",
  check_sent: "evt.check_sent",
  deposit_reminder: "evt.deposit_reminder",
  deposited: "evt.deposited",
  payment_void: "evt.payment_void",
};

export function eventText(type: string, stage: string | null, t: TFunc = tKo): string {
  return t(EVENT_KEY[type] ?? "evt.other", { stage: stageText(stage, t) });
}

export const fmtTime = (ms: number | null, t: TFunc = tKo) => formatDateTime(t.lang, ms);
