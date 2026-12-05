import { currentProjectId, isDevProject } from "../lib/env";

const serviceAccount = (name: string) => {
  const project = currentProjectId();
  return project && !project.startsWith("demo-") ? `${name}@${project}.iam.gserviceaccount.com` : undefined;
};
export const SIGNATURE_CALLER_SA = serviceAccount("epc-fn-signature");
export const SIGNATURE_INFER_SA = serviceAccount("epc-fn-signature-ai");
export const SIGNATURE_NOTICE_VERSION = "signature-ai-1";
export const SIGNATURE_MODEL_VERSION = "signature-bounds-v1";
export const SIGNATURE_INFER_MAX_MS = 20_000;

export function signatureFakeEnabled(): boolean {
  return process.env.SIGNATURE_AI_FAKE === "true" && (isDevProject() ||
    (currentProjectId().startsWith("demo-") && (process.env.FUNCTIONS_EMULATOR === "true" || !!process.env.FIRESTORE_EMULATOR_HOST)));
}

export function approvedSignatureModel(): string | null {
  const model = process.env.SIGNATURE_MODEL_ID;
  return process.env.SIGNATURE_AI_APPROVED === "true" && model &&
    /^gemini-[a-z0-9][a-z0-9.-]{0,74}$/.test(model) ? model : null;
}

export function signatureInferUrl(): string | null {
  try {
    const url = new URL(process.env.SIGNATURE_INFER_URL ?? "");
    return url.protocol === "https:" && /^[a-z0-9-]+\.(?:a\.)?run\.app$/.test(url.hostname) &&
      !url.port && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash
      ? url.origin : null;
  } catch {
    return null;
  }
}
