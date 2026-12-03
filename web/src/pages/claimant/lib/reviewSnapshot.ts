import { type AttachmentState } from "./upload";
import { toServerForm, type OwnCheckResult, type UiForm } from "./formModel";

export type OwnResults = Record<string, OwnCheckResult | null>;

export interface ReviewSnapshot {
  form: UiForm;
  payload: ReturnType<typeof toServerForm>;
  ownDup: OwnResults;
  version: number;
  attachmentVersion: number;
}

function sameSet(a: string[], b: string[]) {
  const ids = new Set(a);
  return ids.size === a.length && a.length === b.length && b.every((id) => ids.delete(id));
}

export function reviewAttachmentsMatch(f: UiForm, state: AttachmentState): boolean {
  const files = f.receipts.flatMap((r) => r.files);
  if (files.some((file) => file.status !== "done" || (file.kind === "new" ? !file.slotId || !file.generation || !file.sha256 : !file.fileId))) return false;
  const uploadedIds = files.flatMap((f) => f.kind === "new" ? [f.slotId!] : []);
  const keptIds = files.flatMap((f) => f.kind === "existing" ? [f.fileId!] : []);
  return !(state.expiredSlotIds?.length) && sameSet(uploadedIds, state.openSlotIds) && sameSet(keptIds, state.keptFileIds);
}

export function reviewSnapshot(form: UiForm, ownDup: OwnResults, { version, attachmentVersion }: Pick<AttachmentState, "version" | "attachmentVersion">): ReviewSnapshot {
  const frozenForm = structuredClone(form);
  return { form: frozenForm, ownDup: structuredClone(ownDup), payload: toServerForm(frozenForm), version, attachmentVersion };
}

/** Email verification can advance the draft version without changing any attachments. */
export function rebindReview<T extends ReviewSnapshot>(frozen: T, state: AttachmentState): T | null {
  if (frozen.attachmentVersion !== state.attachmentVersion || !reviewAttachmentsMatch(frozen.form, state)) return null;
  return { ...frozen, version: state.version };
}
