// Raw callable handlers of the ocr module for tests (not exported from the functions entry point).
import { setOcrConsentDef } from "./consent";
import { suggestReceiptFieldsDef } from "./suggest";
import { adminGetOcrSettingsDef, adminUpdateOcrSettingsDef } from "./admin";

export const ocrHandlers = {
  setOcrConsent: setOcrConsentDef.handler,
  suggestReceiptFields: suggestReceiptFieldsDef.handler,
  adminUpdateOcrSettings: adminUpdateOcrSettingsDef.handler,
  adminGetOcrSettings: adminGetOcrSettingsDef.handler,
};
