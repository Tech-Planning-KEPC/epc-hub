// Runtime service accounts per function group (design 7.2 권한 분리). Created by scripts/infra/setup-project.cjs.
//  - epc-fn-runtime: default for every function (no access to GMAIL_APP_PASSWORD)
//  - epc-fn-mail-send: functions that send mail (read GMAIL_APP_PASSWORD only)
//  - epc-fn-mail-admin: the sender-change function (add GMAIL_APP_PASSWORD versions only)
//  - epc-fn-ocr: ocrInfer only (custom predict-only role + log writing; no Firestore, Storage or secrets; design 6.9.6)
// In the emulators (demo-* projects) no service account is set.
const project = process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? "";
const sa = (name: string) => (project && !project.startsWith("demo-") ? `${name}@${project}.iam.gserviceaccount.com` : undefined);

export const RUNTIME_SA = sa("epc-fn-runtime");
export const MAIL_SEND_SA = sa("epc-fn-mail-send");
export const MAIL_ADMIN_SA = sa("epc-fn-mail-admin");
export const OCR_SA = sa("epc-fn-ocr");
