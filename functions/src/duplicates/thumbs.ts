// Short-lived signed URLs for private thumbnails (finance comparison screen; design 6.8, 10.1.6: 5 minutes).
// Production: V4 signed URL. The Storage emulator cannot sign, and a plain `?alt=media` URL is rejected by the
// emulator's rules (403), so there we use a download-token URL (same approach as claims/read.ts signedReadUrl;
// production never hands out download tokens from here).
import { randomUUID } from "node:crypto";
import { LIMITS } from "../shared/constants";
import { bucket } from "../lib/firebase";

export function storageEmulatorHost(): string | null {
  return process.env.FIREBASE_STORAGE_EMULATOR_HOST || process.env.STORAGE_EMULATOR_HOST || null;
}

export async function thumbUrl(path: string | null | undefined): Promise<string | null> {
  if (!path) return null;
  try {
    const b = bucket();
    const f = b.file(path);
    const emu = storageEmulatorHost();
    if (emu) {
      const [meta] = await f.getMetadata();
      let token = (meta.metadata?.firebaseStorageDownloadTokens as string | undefined)?.split(",")[0];
      if (!token) {
        token = randomUUID();
        await f.setMetadata({ metadata: { firebaseStorageDownloadTokens: token } });
      }
      const host = emu.replace(/^https?:\/\//, "");
      return `http://${host}/v0/b/${b.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
    }
    const [url] = await f.getSignedUrl({
      version: "v4",
      action: "read",
      expires: Date.now() + LIMITS.receiptUrlSeconds * 1000,
    });
    return url;
  } catch {
    return null;
  }
}
