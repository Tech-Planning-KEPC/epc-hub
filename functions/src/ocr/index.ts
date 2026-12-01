// ocr module: receipt auto-read (design.md 6.9, 11장 setOcrConsent / suggestReceiptFields / ocrInfer /
// adminUpdateOcrSettings). Handlers are exported for tests.
import { setOcrConsentDef } from "./consent";
import { suggestReceiptFieldsDef } from "./suggest";
import { adminGetOcrSettingsDef, adminUpdateOcrSettingsDef } from "./admin";

export { ocrInfer } from "./infer";
// 6.9.7 제출값 일치 집계: one stats increment per event (the daily job re-processes missed events).
export { onOcrStatEventCreated } from "./stats";
export const setOcrConsent = setOcrConsentDef.fn;
export const suggestReceiptFields = suggestReceiptFieldsDef.fn;
export const adminUpdateOcrSettings = adminUpdateOcrSettingsDef.fn;
export const adminGetOcrSettings = adminGetOcrSettingsDef.fn;

export const ocrHandlers = {
  setOcrConsent: setOcrConsentDef.handler,
  suggestReceiptFields: suggestReceiptFieldsDef.handler,
  adminUpdateOcrSettings: adminUpdateOcrSettingsDef.handler,
  adminGetOcrSettings: adminGetOcrSettingsDef.handler,
};
