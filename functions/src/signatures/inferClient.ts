import { GoogleAuth } from "google-auth-library";
import { validSignatureBox, type SignaturePhoto } from "./image";
import { signatureFakeEnabled, signatureInferUrl, SIGNATURE_MODEL_VERSION } from "./aiConfig";
import type { SignatureInferResult } from "./infer";

const auth = new GoogleAuth();

function fakeLocate({ pixels: { width, height, data } }: SignaturePhoto): SignatureInferResult {
  let left = width, top = height, right = 0, bottom = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      if ((data[at] + data[at + 1] + data[at + 2]) / 3 >= 128) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + 1);
      bottom = Math.max(bottom, y + 1);
    }
  }
  if (right <= left || bottom <= top) return { code: "ok", box: null };
  const padding = Math.max(4, Math.min(width, height) * 0.03);
  const b = [
    Math.max(0, Math.floor((top - padding) * 1000 / height)),
    Math.max(0, Math.floor((left - padding) * 1000 / width)),
    Math.min(1000, Math.ceil((bottom + padding) * 1000 / height)),
    Math.min(1000, Math.ceil((right + padding) * 1000 / width)),
  ];
  return { code: "ok", box: validSignatureBox(b) ? b : null };
}

export async function locateSignature(photo: SignaturePhoto, deadlineAt: number): Promise<SignatureInferResult> {
  if (signatureFakeEnabled()) return fakeLocate(photo);
  const url = signatureInferUrl();
  if (!url) return { code: "unavailable" };
  try {
    const idTokenClient = await auth.getIdTokenClient(url);
    const timeout = deadlineAt - Date.now();
    if (timeout <= 0) return { code: "timeout" };
    const rsp = await idTokenClient.request<SignatureInferResult>({
      url,
      method: "POST",
      data: { photoBase64: photo.jpeg.toString("base64"), deadlineAt, version: SIGNATURE_MODEL_VERSION },
      timeout,
      retry: false,
      retryConfig: { retry: 0 },
      validateStatus: () => true,
    });
    const answer = rsp.data;
    if (rsp.status !== 200) return { code: "unavailable" };
    if (answer?.code === "ok" && (answer.box === null || validSignatureBox(answer.box))) return answer;
    return { code: answer?.code === "timeout" ? "timeout" : "bad_response" };
  } catch {
    return { code: Date.now() >= deadlineAt ? "timeout" : "unavailable" };
  }
}
