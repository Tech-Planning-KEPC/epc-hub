// Short-lived signed URLs for private thumbnails (finance comparison screen; design 6.8, 10.1.6: 5 minutes).
import { LIMITS } from "../shared/constants";
import { bucket } from "../lib/firebase";

export async function thumbUrl(path: string | null | undefined): Promise<string | null> {
  if (!path) return null;
  try {
    const b = bucket();
    const emu = process.env.FIREBASE_STORAGE_EMULATOR_HOST;
    if (emu) {
      const host = emu.startsWith("http") ? emu : `http://${emu}`;
      return `${host}/v0/b/${b.name}/o/${encodeURIComponent(path)}?alt=media`;
    }
    const [url] = await b.file(path).getSignedUrl({
      version: "v4",
      action: "read",
      expires: Date.now() + LIMITS.receiptUrlSeconds * 1000,
    });
    return url;
  } catch {
    return null;
  }
}
