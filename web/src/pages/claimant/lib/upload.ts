// Receipt uploads reserve a create-only slot; the request ID recovers an allocation whose response was lost.
import { ApiError, call } from "./api";
import { finishTiming, startTiming } from "../../../lib/performance";
import { prepareFile, sha256Hex } from "./images";
import { ensureAnonymous, requireCurrentClaimant } from "./firebase";

export interface Uploaded {
  slotId: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  generation?: string;
}

export interface SlotRequest {
  draftId: string;
  sizeBytes: number;
  contentType: string;
  requestId: string;
}

interface UploadSlot {
  slotId: string;
  path: string;
  version: number;
  status: "open" | "released" | "expired";
}

export interface AttachmentState {
  version: number;
  attachmentVersion: number;
  openSlotIds: string[];
  keptFileIds: string[];
  expiredSlotIds?: string[];
}

const OUTCOME_UNKNOWN = new Set(["deadline-exceeded", "unavailable", "internal", "unknown", "network"]);

export function outcomeUnknown(e: unknown): boolean {
  return e instanceof ApiError ? OUTCOME_UNKNOWN.has(e.code.replace(/^functions\//, "")) : true;
}

export const createSlot = (request: SlotRequest) => {
  const start = startTiming();
  return call<UploadSlot>("createUploadSlot", request).finally(() => finishTiming("upload-slot", start));
};

export const releaseSlot = (draftId: string, slotId: string) =>
  call<{ version: number }>("releaseUploadSlot", { draftId, slotId });

export const getAttachmentState = (draftId: string) => call<AttachmentState>("getDraftAttachmentState", { draftId });

export async function uploadReceiptFile(draftId: string, file: File, options: {
  signal: AbortSignal;
  preparing: (request: SlotRequest) => void;
  allocationUnknown: () => void;
  allocated: (slotId: string) => void;
  progress: (percent: number) => void;
}): Promise<Uploaded> {
  const { signal } = options;
  const uid = await ensureAnonymous();
  const storageSdk = import("./storage");
  // A preparation or slot refusal can complete before the SDK download.
  void storageSdk.catch(() => undefined);
  const { blob, contentType } = await prepareFile(file);
  if (signal.aborted) throw new DOMException("Upload cancelled", "AbortError");
  const request = { draftId, sizeBytes: blob.size, contentType, requestId: crypto.randomUUID() };
  const hashStart = startTiming();
  const hash = sha256Hex(blob).finally(() => finishTiming("receipt-hash", hashStart));
  // If allocation fails immediately, still consume a possibly rejected hash operation.
  void hash.catch(() => undefined);
  options.preparing(request);
  let slot: UploadSlot;
  try {
    slot = await createSlot(request);
  } catch (e) {
    if (!outcomeUnknown(e)) throw e;
    options.allocationUnknown();
    slot = await createSlot(request);
  }
  options.allocated(slot.slotId);
  if (slot.status !== "open") throw new Error("upload_slot_unavailable");
  const { ref, uploadBytesResumable, storage } = await storageSdk;
  const transferStart = startTiming();
  if (signal.aborted) throw new DOMException("Upload cancelled", "AbortError");

  requireCurrentClaimant(uid);
  const task = uploadBytesResumable(ref(storage, slot.path), blob, { contentType });
  const stop = () => task.cancel();
  const unsubscribe = task.on("state_changed", (snapshot) => {
    if (snapshot.totalBytes) options.progress(Math.floor(100 * snapshot.bytesTransferred / snapshot.totalBytes));
  }, () => undefined);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const transfer = (async () => (await task).metadata)().finally(() => finishTiming("receipt-transfer", transferStart));
    const [metadata, sha256] = await Promise.all([transfer, hash]);
    requireCurrentClaimant(uid);
    if (!metadata.generation) throw new Error("upload_generation_missing");
    return { slotId: slot.slotId, contentType, sizeBytes: blob.size, sha256, generation: metadata.generation };
  } catch (e) {
    task.cancel();
    // Complete the cancelled task before releasing the slot.
    await task.catch(() => undefined);
    throw e;
  } finally {
    signal.removeEventListener("abort", stop);
    unsubscribe();
  }
}
