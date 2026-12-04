import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { defineCallable } from "../lib/callable";
import { db, Timestamp } from "../lib/firebase";
import { denied, invalid, precondition } from "../lib/errors";
import { recheckStaffInTx, requireStaff } from "../lib/session";
import { writeAudit } from "../lib/audit";
import { enqueueMail } from "../lib/mailEvents";
import { pacificDate } from "../shared/time";
import { signatureRestoreHold } from "./lifecycle";

export type SignatureMode = "legacy" | "required" | "outage";
export interface SignatureModeState {
  mode: SignatureMode;
  generation: number;
  outageId: string | null;
  outageStartedAt: Timestamp | null;
  unsignedApprovals: number;
}

export const signatureSettingsRef = () => db.doc("settings/signature");
export const signatureEmulator = () => !!process.env.FIRESTORE_EMULATOR_HOST || process.env.FUNCTIONS_EMULATOR === "true";
export const signatureCallableOptions = { enforceAppCheck: !signatureEmulator() };

export function requireSignatureAppCheck(req: CallableRequest<unknown>) {
  if (!signatureEmulator() && !req.app) denied("app_check_required");
}

export async function readSignatureMode(tx?: Transaction): Promise<SignatureModeState> {
  const ref = signatureSettingsRef();
  const value = (await (tx ? tx.get(ref) : ref.get())).data();
  if (value?.mode !== undefined && !["legacy", "required", "outage"].includes(value.mode)) {
    precondition("signature_mode_invalid");
  }
  return {
    mode: value?.mode ?? "legacy",
    generation: value?.generation ?? 0,
    outageId: value?.outageId ?? null,
    outageStartedAt: value?.outageStartedAt ?? null,
    unsignedApprovals: value?.unsignedApprovals ?? 0,
  };
}

const summary = ({ mode, generation }: SignatureModeState) => ({ mode, generation, restoreHold: signatureRestoreHold() });
const recipients = [{ kind: "admins" }, { kind: "ops" }] as const;

export const getClaimApprovalModeDef = defineCallable({ schema: z.object({}), options: signatureCallableOptions }, async (_, req) => {
  const session = await requireStaff(req, { types: ["dept", "chair", "admin"] });
  return db.runTransaction(async (tx) => {
    await recheckStaffInTx(tx, session);
    return summary(await readSignatureMode(tx));
  });
});

export const setClaimApprovalModeDef = defineCallable({
  schema: z.object({ mode: z.enum(["required", "outage"]), expectedGeneration: z.number().int().nonnegative(), reason: z.string().max(200) }),
  options: signatureCallableOptions,
}, async (data, req) => {
  const reason = data.reason.trim();
  if (reason.length < 5) invalid("reason_too_short");
  const session = await requireStaff(req, { types: ["admin"] });
  return db.runTransaction(async (tx) => {
    await recheckStaffInTx(tx, session);
    const current = await readSignatureMode(tx);
    if (signatureRestoreHold()) precondition("signature_restore_hold");
    if (data.expectedGeneration !== current.generation) precondition("signature_mode_changed");
    if (current.mode === data.mode || (current.mode === "legacy" && data.mode === "outage")) precondition("signature_mode_transition");
    const generation = current.generation + 1;
    const ref = db.doc(`signatureModeHistory/${generation}`);
    const now = Timestamp.now();
    const state: SignatureModeState = {
      mode: data.mode,
      generation,
      outageId: data.mode === "outage" ? ref.id : null,
      outageStartedAt: data.mode === "outage" ? now : null,
      unsignedApprovals: 0,
    };
    const actor = { accountId: session.accountId, authUid: session.uid };
    tx.set(signatureSettingsRef(), state, { merge: true });
    tx.create(ref, { previousMode: current.mode, ...state, actor, at: now, reason, previousOutageId: current.outageId,
      previousUnsignedApprovals: current.mode === "outage" ? current.unsignedApprovals : null });
    writeAudit(tx, { action: "signature.mode_change", actor, reason, target: ref.path, details: { previousMode: current.mode, mode: data.mode, generation } });
    enqueueMail(tx, { type: "signature_mode_changed", to: [...recipients], data: { previousMode: current.mode, mode: data.mode, generation, changedAtMs: now.toMillis(), reason } });
    return summary(state);
  });
});

export async function enqueueSignatureOutageReminder(ctx: { nowMs: number; today: string }) {
  return db.runTransaction(async (tx) => {
    const current = await readSignatureMode(tx);
    if (current.mode !== "outage" || !current.outageStartedAt) return { enqueued: false };
    const key = `signature_outage_reminder:${ctx.today}:${current.generation}`;
    if ((await tx.get(db.doc(`mailEvents/${key}`))).exists) return { enqueued: false };
    const days = Math.max(1, (Date.parse(ctx.today) - Date.parse(pacificDate(current.outageStartedAt.toDate()))) / 86_400_000 + 1);
    enqueueMail(tx, { type: "signature_outage_reminder", to: [...recipients], dedupeKey: key,
      data: { generation: current.generation, days, unsignedApprovals: current.unsignedApprovals } }, { createOnly: true });
    return { enqueued: true };
  });
}
