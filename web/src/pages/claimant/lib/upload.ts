// Upload one receipt file through a server-issued slot (design.md 6.5 step 3, 10.3).
import { ref, uploadBytes } from "firebase/storage";
import { storage } from "../../../lib/firebase";
import { call } from "../../../lib/api";
import { prepareFile, sha256Hex } from "./images";

export interface Uploaded {
  slotId: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  previewUrl?: string;
}

export async function uploadReceiptFile(draftId: string, file: File): Promise<Uploaded> {
  const { blob, contentType } = await prepareFile(file);
  const sha256 = await sha256Hex(blob);
  const slot = await call<{ slotId: string; path: string }>("createUploadSlot", { draftId, sizeBytes: blob.size, contentType });
  try {
    await uploadBytes(ref(storage, slot.path), blob, { contentType });
  } catch (e) {
    void releaseSlot(draftId, slot.slotId);
    throw e;
  }
  return {
    slotId: slot.slotId,
    contentType,
    sizeBytes: blob.size,
    sha256,
    previewUrl: URL.createObjectURL(blob),
  };
}

export const releaseSlot = (draftId: string, slotId: string) =>
  call("releaseUploadSlot", { draftId, slotId }).catch(() => undefined);
