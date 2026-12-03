// 9.14.7 로그인용 개인 이메일: the holder changes or removes it in 내 정보; an admin can only remove it (with a reason).
// Same conflict rule as registration (9.14.9): an address already used by another account is reported only AFTER the
// new address's code is verified, with public facts only (label, role, state); the holder may then ask for that
// account's release (requestAccountRelease, registration module) with the returned proof.
//
//   getMyLoginAlias()                     current alias (if valid) and an open change
//   startLoginAliasChange(email)          recent re-auth (admins: with TOTP, enforced by requireStaff); code to the new address
//   verifyLoginAliasChange(requestId, code)  -> { status: "changed" } | { status: "conflict", conflict, releaseProof }
//   removeLoginAlias()                    recent re-auth
//   adminRemoveLoginAlias(accountId, reason)  admin, recent re-auth, audit, remove only
//
// loginAliasChanges/{accountId} (functions only): the one open change of an account; a new start replaces it (the old
// code dies). Bound to the login (authUid), holder round and credential epoch that started it.
import { z } from "zod";
import { LIMITS } from "../shared/constants";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { invalid, notFound, precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { recheckStaffInTx, requireStaff } from "../lib/session";
import { expIn, hmacHex, randomDigits, randomId, signToken } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { isValidReason } from "../shared/claimRules";
import { epochOf, getUserTx, requireAccountId, userRef, type UserDoc } from "./model";
import { normalizeLoginId } from "./loginIds";
import { prepareReleaseAliasTx, prepareSetActiveAliasTx, validLoginAlias } from "./addressReservations";
import { aliasRecentlyChanged } from "./selfReset";

/** 9.14.7: recent re-auth (5 minutes) for changing or removing the login alias. */
const REAUTH_SECONDS = 300;
export const ALIAS_CODE_MINUTES = LIMITS.emailCodeMinutes;
/** Lifetime of the proof that lets the holder ask for the conflicting account's release (9.14.9). */
export const ALIAS_RELEASE_PROOF_HOURS = 24;

const changeRef = (accountId: string) => db.doc(`loginAliasChanges/${accountId}`);
const codeHashOf = (accountId: string, requestId: string, code: string) => hmacHex("login-alias-code", accountId, requestId, code);

interface ChangeDoc {
  requestId: string;
  email: string;
  authUid: string;
  holderRound: number;
  epoch: number;
  codeHash: string | null;
  attempts: number;
  expiresAt: Timestamp;
  status: "sent" | "conflict";
}

// ---------- read ----------

export const getMyLoginAliasDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  const s = await requireStaff(req);
  const u = (await userRef(s.accountId).get()).data() as UserDoc | undefined;
  if (!u) notFound("account_not_found");
  const a = await validLoginAlias(u);
  const c = (await changeRef(s.accountId).get()).data() as ChangeDoc | undefined;
  const open = c && c.status === "sent" && c.authUid === s.uid && c.expiresAt.toMillis() > Date.now() ? c : null;
  return {
    alias: a ? { email: a.email, setAt: a.setAt?.toMillis?.() ?? null, changedAt: a.changedAt?.toMillis?.() ?? null } : null,
    /** 9.14.8: self reset by personal email is not available for 72 hours after a change. */
    recentlyChanged: a ? aliasRecentlyChanged(u) : false,
    change: open ? { requestId: open.requestId, email: open.email, expiresAt: open.expiresAt.toMillis() } : null,
  };
});

// ---------- change ----------

export const startLoginAliasChangeDef = defineCallable({ schema: z.object({ email: z.string().max(300) }) }, async (data, req) => {
  const s = await requireStaff(req, { recentAuthSeconds: REAUTH_SECONDS });
  const email = normalizeLoginId(data.email);
  if (!email) invalid("invalid_email", "이메일 형식이 올바르지 않습니다.");
  await hitLimits([
    { key: `aliasCode:addr:${email}`, max: 5, windowSeconds: 3600 },
    { key: `aliasCode:acct:${s.accountId}`, max: 10, windowSeconds: 3600 },
    { key: `aliasCode:all`, max: 500, windowSeconds: 86400 },
  ]);
  const code = randomDigits(6);
  const requestId = randomId(18);
  return db.runTransaction(async (tx) => {
    const u = (await recheckStaffInTx(tx, s)) as UserDoc;
    if (u.loginId === email) precondition("same_as_login_id", "로그인 아이디와 같은 주소입니다. 로그인 아이디로 이미 로그인할 수 있습니다.");
    if (u.loginAlias?.email === email) precondition("alias_unchanged", "지금 쓰는 주소와 같습니다.");
    const expiresAt = Timestamp.fromMillis(Date.now() + ALIAS_CODE_MINUTES * 60_000);
    tx.set(changeRef(s.accountId), {
      requestId,
      email,
      authUid: s.uid,
      holderRound: u.holderRound,
      epoch: epochOf(u),
      codeHash: codeHashOf(s.accountId, requestId, code),
      attempts: 0,
      expiresAt,
      status: "sent",
      createdAt: FieldValue.serverTimestamp(),
    } satisfies ChangeDoc & { createdAt: unknown });
    enqueueMail(tx, { type: "login_alias_code", to: [{ kind: "address", email }], data: { code, minutes: ALIAS_CODE_MINUTES, accountId: s.accountId } });
    return { requestId, email, minutes: ALIAS_CODE_MINUTES, expiresAt: expiresAt.toMillis() };
  });
});

/** Public facts about the account that already uses the address (9.14.9: no holder data). */
export interface AliasConflictInfo {
  label: string;
  accountType: string;
  /** active = 사용 중, pending = 등록 신청 중. */
  state: "active" | "pending";
  /** primary = that account's login id (release by reset does not free it), alias = its personal email. */
  kind: "primary" | "alias";
}

export const verifyLoginAliasChangeDef = defineCallable(
  { schema: z.object({ requestId: z.string().min(8).max(64), code: z.string().max(12) }) },
  async (data, req) => {
    const s = await requireStaff(req);
    const out = await db.runTransaction(async (tx) => {
      const u = (await recheckStaffInTx(tx, s)) as UserDoc;
      const snap = await tx.get(changeRef(s.accountId));
      const c = snap.data() as ChangeDoc | undefined;
      if (!c || c.requestId !== data.requestId || c.status !== "sent" || !c.codeHash) return { r: "code_expired" as const };
      if (c.authUid !== s.uid || c.holderRound !== u.holderRound || c.epoch !== epochOf(u)) return { r: "code_expired" as const };
      if ((c.attempts ?? 0) >= LIMITS.emailCodeMaxAttempts) return { r: "code_locked" as const };
      if (c.expiresAt.toMillis() <= Date.now()) return { r: "code_expired" as const };
      if (codeHashOf(s.accountId, c.requestId, data.code.trim()) !== c.codeHash) {
        tx.update(snap.ref, { attempts: FieldValue.increment(1) });
        return { r: "code_invalid" as const };
      }
      const prev = u.loginAlias ?? null;
      const set = await prepareSetActiveAliasTx(tx, { accountId: s.accountId, address: c.email });
      // ---- writes ----
      if (!set.ok) {
        if (set.reason === "taken") {
          tx.update(snap.ref, { status: "conflict", codeHash: null, conflictAt: FieldValue.serverTimestamp() });
          const cf = set.conflict;
          writeAudit(tx, {
            action: "login_alias.change_conflict",
            actor: { accountId: s.accountId, authUid: s.uid },
            target: `users/${s.accountId}`,
            details: { conflictAccountId: cf.accountId, kind: cf.kind, state: cf.state, holderRound: u.holderRound },
          });
          const conflict: AliasConflictInfo = { label: cf.label, accountType: cf.accountType, state: cf.state, kind: cf.kind };
          const releaseProof = signToken({
            p: "alias_release",
            exp: expIn(ALIAS_RELEASE_PROOF_HOURS / 24),
            a: s.accountId,
            r: u.holderRound,
            e: c.email,
            c: cf.accountId,
          });
          return { r: "conflict" as const, conflict, releaseProof };
        }
        tx.delete(snap.ref);
        return { r: set.reason };
      }
      set.apply();
      tx.delete(snap.ref);
      if (prev && prev.email !== set.email) {
        enqueueMail(tx, { type: "login_alias_changed", to: [{ kind: "address", email: prev.email }], data: { accountId: s.accountId, change: "replaced", by: "self" } });
      }
      enqueueMail(tx, { type: "login_alias_changed", to: [{ kind: "address", email: set.email }], data: { accountId: s.accountId, change: "added", by: "self" } });
      writeAudit(tx, {
        action: prev ? "login_alias.change" : "login_alias.add",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `users/${s.accountId}`,
        details: { keyHash: set.keyHash, previousKeyHash: prev?.keyHash ?? null, holderRound: u.holderRound },
      });
      return { r: "ok" as const };
    });
    if (out.r === "ok") return { status: "changed" as const };
    if (out.r === "conflict") return { status: "conflict" as const, conflict: out.conflict, releaseProof: out.releaseProof };
    if (out.r === "code_invalid" || out.r === "code_locked" || out.r === "code_expired") invalid(out.r, "확인 코드가 맞지 않습니다.");
    if (out.r === "same_as_primary") precondition("same_as_login_id", "로그인 아이디와 같은 주소입니다.");
    if (out.r === "unchanged") precondition("alias_unchanged", "지금 쓰는 주소와 같습니다.");
    precondition("login_not_active");
  },
);

// ---------- remove ----------

export const removeLoginAliasDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  const s = await requireStaff(req, { recentAuthSeconds: REAUTH_SECONDS });
  await db.runTransaction(async (tx) => {
    const u = (await recheckStaffInTx(tx, s)) as UserDoc;
    await removeAliasTx(tx, u, { accountId: s.accountId, authUid: s.uid }, "self", null);
  });
  return { removed: true };
});

export const adminRemoveLoginAliasDef = defineCallable(
  { schema: z.object({ accountId: z.string().max(100), reason: z.string().max(200) }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
    if (!isValidReason(data.reason)) invalid("reason_required", "사유를 5자 이상 적어 주세요.");
    const id = requireAccountId(data.accountId);
    await db.runTransaction(async (tx) => {
      await recheckStaffInTx(tx, s);
      const u = await getUserTx(tx, id);
      if (!u) notFound("account_not_found");
      await removeAliasTx(tx, u, { accountId: s.accountId, authUid: s.uid }, "admin", data.reason.trim());
    });
    return { removed: true };
  },
);

async function removeAliasTx(tx: FirebaseFirestore.Transaction, u: UserDoc, actor: { accountId: string; authUid: string }, by: "self" | "admin", reason: string | null) {
  const a = u.loginAlias;
  if (!a) precondition("no_login_alias", "등록된 로그인용 개인 이메일이 없습니다.");
  const rel = await prepareReleaseAliasTx(tx, { accountId: u.accountId, keyHash: a.keyHash, reservationId: a.reservationId });
  rel.apply();
  if (!rel.userCleared.active) tx.update(userRef(u.accountId), { loginAlias: null });
  enqueueMail(tx, { type: "login_alias_changed", to: [{ kind: "address", email: a.email }], data: { accountId: u.accountId, change: "removed", by } });
  writeAudit(tx, {
    action: by === "admin" ? "login_alias.admin_remove" : "login_alias.remove",
    actor,
    target: `users/${u.accountId}`,
    reason,
    details: { keyHash: a.keyHash, holderRound: u.holderRound, by },
  });
}
