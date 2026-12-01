// The common check (design.md 6.9.3 공통 검사). Reservation, send approval and result commit all use gateCheck;
// status uses the same function without pinned generations (6.9.3 첫 응답 유실 조회의 불변식).
// settings/ocr.consentMode "implicit" (1.14 default) skips the consent part; "explicit" keeps the 1.13 check.
import type { Transaction } from "firebase-admin/firestore";
import { draftRef, slotsCol } from "../claimant/drafts";
import { uploadPath } from "../claimant/slots";
import type { DraftDoc, SlotDoc } from "../claimant/types";
import { OCR_NOTICE_VERSION } from "./constants";
import { consentRef, specHashOf, type OcrConsentDoc, type OcrRunDoc, type PinnedSlot } from "./model";
import { getOcrSettingsInTx, implicitConsent, type OcrSettings } from "./settings";

export interface GateSnapshot {
  draft: DraftDoc | undefined;
  slots: (SlotDoc | undefined)[];
  consent: OcrConsentDoc | undefined;
  settings: OcrSettings;
}

/** Read everything the common check needs (reads only; call before any write of the transaction). */
export async function readGate(tx: Transaction, draftId: string, slotIds: string[]): Promise<GateSnapshot> {
  const [draftSnap, consentSnap, settings, ...slotSnaps] = await Promise.all([
    tx.get(draftRef(draftId)),
    tx.get(consentRef(draftId)),
    getOcrSettingsInTx(tx),
    ...slotIds.map((id) => tx.get(slotsCol(draftId).doc(id))),
  ]);
  return {
    draft: draftSnap.data(),
    consent: consentSnap.data(),
    settings,
    slots: slotSnaps.map((s) => s.data() as SlotDoc | undefined),
  };
}

export type GateFailure = "draft" | "slot" | "disabled" | "consent" | "settings" | "run";

export interface GateExpect {
  uid: string;
  draftId: string;
  slotIds: string[];
  nowMs: number;
  /** Reservation: the pins of step 3; approval/commit: the run's own pins. Status: null (invariant, 6.9.3). */
  pins: PinnedSlot[] | null;
  /** consentGen the run carries (reservation: the screen's gen for start, current for retry). */
  consentGen: number | null;
  /** settingsGen / specHash the run carries (reservation: null = record the current values). */
  settingsGen: number | null;
  specHash: string | null;
  /** Approval/commit: the run doc and our runId. */
  run?: { doc: OcrRunDoc | undefined; runId: string };
}

/** Draft: exists, owned by this anonymous session, open, unexpired, unlocked, not cleaning, a new/revision draft. */
export function draftOk(d: DraftDoc | undefined, uid: string, nowMs: number): d is DraftDoc {
  if (!d || d.uid !== uid) return false;
  if (d.status !== "open") return false; // also refuses "cleaning", "submitted", "void"
  if (d.kind !== "new" && d.kind !== "revision") return false;
  if (d.expiresAt.toMillis() <= nowMs) return false;
  if (d.lock && d.lock.expiresAt.toMillis() > nowMs) return false;
  return true;
}

/** Slots: all of this draft and UID, open, unexpired, same path (and the pinned path when given). */
export function slotsOk(snap: Pick<GateSnapshot, "slots">, e: Pick<GateExpect, "uid" | "draftId" | "slotIds" | "nowMs" | "pins">): boolean {
  return e.slotIds.every((id, i) => {
    const s = snap.slots[i];
    if (!s || s.uid !== e.uid || s.draftId !== e.draftId || s.status !== "open") return false;
    if (s.expiresAt.toMillis() <= e.nowMs) return false;
    if (s.path !== uploadPath(e.uid, e.draftId, id)) return false;
    if (e.pins) {
      const p = e.pins.find((x) => x.slotId === id);
      if (!p || p.path !== s.path) return false;
    }
    return true;
  });
}

/** The consent generation runs use under these settings: 0 in implicit mode, else the record's (-1 = none). */
export function consentGenOf(snap: Pick<GateSnapshot, "settings" | "consent">): number {
  return implicitConsent(snap.settings) ? 0 : snap.consent?.consentGen ?? -1;
}

export function consentOk(c: OcrConsentDoc | undefined, gen: number | null): boolean {
  return !!c && c.on === true && c.noticeVersion === OCR_NOTICE_VERSION && (gen === null || c.consentGen === gen);
}

/** First failing part, or null when everything passes. */
export function gateCheck(snap: GateSnapshot, e: GateExpect): GateFailure | null {
  if (!draftOk(snap.draft, e.uid, e.nowMs)) return "draft";
  if (!slotsOk(snap, e)) return "slot";
  if (!snap.settings.enabled) return "disabled";
  // Implicit mode (1.14 default): the consent part is skipped (the screen's consentGen is ignored; runs carry 0).
  // A mode switch bumps the settings generation, so a run made under the other mode fails the settings part below.
  if (!implicitConsent(snap.settings) && !consentOk(snap.consent, e.consentGen)) return "consent";
  if (e.settingsGen !== null && snap.settings.generation !== e.settingsGen) return "settings";
  if (e.specHash !== null && specHashOf(snap.settings) !== e.specHash) return "settings";
  if (e.run) {
    const r = e.run.doc;
    if (!r || r.runId !== e.run.runId) return "run";
    // The run's pinned generations must be the ones this execution pinned.
    if (e.pins) {
      const mine = new Map(e.pins.map((p) => [p.slotId, `${p.path}#${p.generation}`]));
      if (r.slots.length !== mine.size || r.slots.some((p) => mine.get(p.slotId) !== `${p.path}#${p.generation}`)) return "run";
    }
  }
  return null;
}
