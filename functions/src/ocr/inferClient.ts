// suggestReceiptFields -> ocrInfer (design.md 6.9.4 배포). The caller gets an ID token with the default credentials
// (epc-fn-runtime) whose audience is ocrInfer's real run.app URL (deploy config OCR_INFER_URL) and calls that URL.
// No retries. With OCR_FAKE=1 (emulator/tests) ocrInfer's core runs in-process with the fake model.
import { GoogleAuth } from "google-auth-library";
import { inferCore, type InferBody, type InferResponse } from "./infer";

export interface InferClient {
  infer(body: InferBody, timeoutMs: number): Promise<InferResponse>;
  /** Wake ocrInfer (no model call). Never throws. */
  warm?(timeoutMs: number): Promise<void>;
}

const ZERO = { inputTokens: 0, outputTokens: 0, latencyMs: 0 };

/** Audience and target: the deployed function URL (env/config). */
export const ocrInferUrl = () => process.env.OCR_INFER_URL ?? "";

export function httpInferClient(): InferClient {
  const auth = new GoogleAuth();
  return {
    async infer(body, timeoutMs) {
      const url = ocrInferUrl();
      if (!url) return { code: "internal", usage: ZERO };
      try {
        const client = await auth.getIdTokenClient(url);
        const res = await client.request<InferResponse>({
          url,
          method: "POST",
          data: body,
          timeout: timeoutMs,
          retry: false,
          retryConfig: { retry: 0 },
          validateStatus: () => true,
        });
        const d = res.data as Partial<InferResponse> | undefined;
        if (!d || typeof d.code !== "string") return { code: "internal", usage: ZERO };
        return { code: d.code, result: d.result, usage: { ...ZERO, ...(d.usage ?? {}) } };
      } catch (e: any) {
        // Fixed codes only; the error (which may carry the request body) is dropped.
        const timedOut = /timeout|ETIMEDOUT|ECONNABORTED|aborted/i.test(String(e?.code ?? "") + String(e?.name ?? ""));
        return { code: timedOut ? "timeout" : "internal", usage: ZERO };
      }
    },
    async warm(timeoutMs) {
      const url = ocrInferUrl();
      if (!url) return;
      try {
        const client = await auth.getIdTokenClient(url);
        await client.request({ url, method: "POST", data: { warm: true }, timeout: timeoutMs, retry: false, retryConfig: { retry: 0 }, validateStatus: () => true });
      } catch {
        // best effort
      }
    },
  };
}

export function inProcessInferClient(): InferClient {
  return { infer: (body) => inferCore(body) };
}

let override: InferClient | null = null;
/** Tests: inject a fake ocrInfer (null = default). */
export function setInferClient(c: InferClient | null) {
  override = c;
}
/**
 * False when the default HTTP client would have nowhere to send (deployed without OCR_INFER_URL). suggestReceiptFields
 * then answers "disabled" before reserving quota or a run (the URL is written by setup-project.cjs --ocr-url after
 * the first functions deploy, and needs one more deploy to take effect).
 */
export function inferConfigured(): boolean {
  return !!override || process.env.OCR_FAKE === "1" || !!ocrInferUrl();
}

export function inferClient(): InferClient {
  if (override) return override;
  return process.env.OCR_FAKE === "1" ? inProcessInferClient() : httpInferClient();
}
