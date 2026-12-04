import type { Transaction } from "firebase-admin/firestore";
import type { UserDoc } from "../accounts/model";
import { isTemporaryFormat, isTemporaryLoginId, loginIdKey, normalizeLoginId, reservationHeldBy, type LoginIdReservation } from "../accounts/loginIds";
import { db } from "../lib/firebase";
import { sha256Hex } from "../lib/links";
import type { UserAccount } from "../shared/types";

export interface ApprovalContact {
  name: string | null;
  email: string | null;
  phone: string | null;
  emailSource: "notification" | "role" | "personal" | null;
}

function validEmail(raw: unknown) {
  const email = normalizeLoginId(raw);
  return email && !isTemporaryFormat(email) ? email : null;
}

/** The same source ordering and reservation validation is used at preview and commit. */
export async function readApproverContact(tx: Transaction, account: UserAccount): Promise<ApprovalContact> {
  const profile = account as UserDoc;
  const contact = { name: profile.holderName ?? null, phone: profile.holderPhone ?? null };
  const notify = await tx.get(db.collection(`users/${profile.accountId}/notifyEmails`).where("status", "==", "verified"));
  const newest = notify.docs
    .filter((doc) => doc.get("loginMail") !== true && validEmail(doc.get("email")))
    .sort((a, b) => (b.get("verifiedAt")?.toMillis?.() ?? 0) - (a.get("verifiedAt")?.toMillis?.() ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  if (newest) return { ...contact, email: validEmail(newest.get("email")), emailSource: "notification" };
  const roleEmail = validEmail(profile.loginId);
  if (roleEmail && !isTemporaryLoginId(profile)) return { ...contact, email: roleEmail, emailSource: "role" };
  const alias = profile.loginAlias;
  const personal = validEmail(alias?.email);
  if (alias && personal && alias.keyHash === loginIdKey(personal) && alias.holderRound === profile.holderRound) {
    const reservation = (await tx.get(db.doc(`loginIds/${alias.keyHash}`))).data() as LoginIdReservation | undefined;
    if (reservation?.kind === "alias" && reservation.state === "active" && reservationHeldBy(reservation, profile, personal, alias.keyHash)) {
      return { ...contact, email: personal, emailSource: "personal" };
    }
  }
  return { ...contact, email: null, emailSource: null };
}

export function approvalContactHash(contact: ApprovalContact): string {
  return sha256Hex(JSON.stringify([contact.name, contact.email, contact.phone, contact.emailSource]));
}
