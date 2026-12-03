// mail module: export every Cloud Function of this module from here.
import { adminListMailJobsDef, adminRetryMailJobDef } from "./jobsAdmin";
import { adminGetMailSettingsDef, adminRevertMailSenderDef, adminUpdateMailSenderDef, confirmMailSenderChangeDef } from "./senderAdmin";

export { onMailEventCreated, onMailJobCreated, mailRetry, mailWorker } from "./triggers";

export const adminUpdateMailSender = adminUpdateMailSenderDef.fn;
export const confirmMailSenderChange = confirmMailSenderChangeDef.fn;
export const adminRevertMailSender = adminRevertMailSenderDef.fn;
export const adminGetMailSettings = adminGetMailSettingsDef.fn;
export const adminRetryMailJob = adminRetryMailJobDef.fn;
export const adminListMailJobs = adminListMailJobsDef.fn;

