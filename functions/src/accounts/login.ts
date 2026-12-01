// Login helpers: getMyAccount, getLoginEmail (9.11 응답 안정성), initialLogin (9.2), beforeSignIn (9.11 새 로그인 검사).
import { z } from "zod";
import { beforeUserSignedIn, HttpsError, type AuthBlockingEvent } from "firebase-functions/v2/identity";
import { LIMITS, REGION } from "../shared/constants";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { denied } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { clientIp, loginEmailFor, requireStaff } from "../lib/session";
import { expIn, hmacHex, randomDigits, signToken } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import type { AuthAccount } from "../shared/types";
import { authAccountRef, getUserTx, notifyEmailsCol, userRef, type UserDoc } from "./model";
import {
  initialChallengeRef,
  loginIdKey,
  normalizeLoginId,
  readPolicyTx,
  readReservationTx,
  registrationBlock,
  resolveLoginId,
  voidLoginProofs,
  type policyModeOf,
  type ReservationState,
} from "./loginIds";

export const REGISTER_TOKEN_HOURS = 2;

// ---------- getMyAccount ----------

/** Is the current login id a verified "login mail" notify entry? (9.13 새 로그인 메일 확인 안내) */
export async function loginMailState(u: UserDoc) {
  const es = await notifyEmailsCol(u.accountId).where("loginMail", "==", true).get();
  const verified = !!u.loginId && es.docs.some((d) => d.get("email") === u.loginId && d.get("status") === "verified");
  const removed = u.loginMailRemovedVersion != null && u.loginMailRemovedVersion === (u.loginIdVersion ?? 0);
  return { loginMailVerified: verified, loginMailPrompt: !!u.loginId && !verified && !removed };
}

export const getMyAccountDef = defineCallable({ schema: z.object({}).passthrough() }, async (_data, req) => {
  const s = await requireStaff(req);
  const snap = await userRef(s.accountId).get();
  const u = snap.data() as UserDoc | undefined;
  if (!u || u.authUid !== s.uid || u.status !== "active") denied("login_not_active");
  const authTimeMs = s.authTime * 1000;
  if (!u.lastLoginAt || u.lastLoginAt.toMillis() < authTimeMs) {
    await userRef(s.accountId).update({ lastLoginAt: Timestamp.fromMillis(authTimeMs) }).catch(() => undefined);
  }
  return {
    accountId: u.accountId,
    accountType: u.accountType,
    scopeCode: u.scopeCode,
    label: u.label,
    holderName: u.holderName,
    holderPhone: u.holderPhone,
    status: u.status,
    holderRound: u.holderRound,
    openAssignments: u.openAssignments ?? 0,
    loginId: u.loginId ?? null,
    ...(await loginMailState(u)),
  };
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs `fn`, then waits so the whole call takes at least `minMs` (same timing whatever the outcome). */
async function withMinTime<T>(minMs: number, fn: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await fn();
  } finally {
    const left = minMs - (Date.now() - started);
    if (left > 0) await sleep(left);
  }
}

/** Key of the per-id limit: the account code when the id resolves, else the normalized (or raw) input (9.13 한도). */
const idLimitKey = (u: UserDoc | null, normalized: string | null, raw: string) => (u ? `acct:${u.accountId}` : `in:${normalized ?? raw}`);

// ---------- getLoginEmail ----------

/** Stable fake address for unknown / unlinked ids: same shape as a real login address (28 hex chars). */
export const fakeLoginEmail = (key: string) => loginEmailFor(hmacHex("fake-login-email", key).slice(0, 28));

export const LOGIN_EMAIL_MIN_MS = 300;

export const getLoginEmailDef = defineCallable({ schema: z.object({ loginId: z.string().max(300) }) }, async (data, req) =>
  withMinTime(LOGIN_EMAIL_MIN_MS, async () => {
    const raw = data.loginId.trim().toLowerCase();
    // IP and global limits first, whether or not the id exists (9.13 요청 한도).
    await hitLimits([
      { key: `loginEmail:ip:${clientIp(req)}`, max: 30, windowSeconds: 3600 },
      { key: `loginEmail:all`, max: 2000, windowSeconds: 86400 },
    ]);
    const id = normalizeLoginId(raw);
    const u = id ? await resolveLoginId(id) : null;
    await hitLimits([{ key: `loginEmail:${idLimitKey(u, id, raw)}`, max: 20, windowSeconds: 3600 }]);
    // Login is by the full address only; a bare account code never resolves (2.2).
    const email = u && u.status === "active" && u.authUid ? loginEmailFor(u.authUid) : fakeLoginEmail(id ?? raw);
    return { email };
  }),
);

// ---------- initialLogin / verifyInitialLogin (9.2 로그인 메일 확인) ----------

export const INITIAL_LOGIN_MIN_MS = 300;
/** verifyInitialLogin floor: covers a read + commit transaction so fake and real challenge ids look the same. */
export const VERIFY_INITIAL_MIN_MS = 300;
export const INITIAL_CODE_MINUTES = LIMITS.emailCodeMinutes;
export const INITIAL_CODE_MAX_ATTEMPTS = LIMITS.emailCodeMaxAttempts;

export const challengeCodeHash = (challengeId: string, code: string) => hmacHex("initial-login-code", challengeId, code);

/** initialLoginChallenges/{id} (5.9). */
export interface InitialChallengeDoc {
  accountId: string;
  holderRound: number;
  registrationRequestNo: number;
  registrationGrantNo: number;
  loginId: string;
  loginIdKey: string;
  loginIdVersion: number;
  codeHash: string;
  expiresAt: Timestamp;
  attempts: number;
  status: "pending" | "used" | "void";
  /** Set when used: the register token is re-signed from these on a lost-response retry (same token). */
  tokenExp?: number | null;
  createdAt?: unknown;
  usedAt?: unknown;
}

/** Same message for every outcome, sent or not (9.2 같은 응답). */
const SENT_MESSAGE = "입력한 정보가 맞으면 로그인 메일로 확인 코드를 보냈습니다.";

export const initialLoginDef = defineCallable(
  { schema: z.object({ loginId: z.string().max(300), password: z.string().max(200) }) },
  async (data, req) =>
    withMinTime(INITIAL_LOGIN_MIN_MS, async () => {
      // A random id of the same shape is answered when nothing is sent; it is never stored.
      const challengeId = db.collection("initialLoginChallenges").doc().id;
      const answer = { challengeId, minutes: INITIAL_CODE_MINUTES, message: SENT_MESSAGE };
      const raw = data.loginId.trim().toLowerCase();
      await hitLimits([
        { key: `initialLogin:ip:${clientIp(req)}`, max: 10, windowSeconds: 3600 },
        { key: `initialLogin:all`, max: 500, windowSeconds: 86400 },
      ]);
      const id = normalizeLoginId(raw);
      const found = id ? await resolveLoginId(id) : null;
      await hitLimits([{ key: `initialLogin:${idLimitKey(found, id, raw)}`, max: 5, windowSeconds: 3600 }]);
      if (!id || !found) return answer;
      const code = randomDigits(6);
      await db.runTransaction(async (tx) => {
        const u = await getUserTx(tx, found.accountId);
        const res = await readReservationTx(tx, id);
        const mode = await readPolicyTx(tx);
        if (!u || !res.holder || res.holder.accountId !== u.accountId || u.loginId !== id) return;
        if (u.status !== "unregistered") return;
        if (Date.now() >= (u.initialLoginUntil?.toMillis() ?? 0)) return;
        if ((u.initialLoginFailures ?? 0) >= LIMITS.initialLoginMaxFailures) return;
        if (data.password.trim().toLowerCase() !== u.accountId) {
          tx.update(userRef(u.accountId), { initialLoginFailures: FieldValue.increment(1) });
          return;
        }
        // 운영 차단 (stage 1 of 4): no code, same answer.
        if (registrationBlock(mode, u)) return;
        const doc: InitialChallengeDoc = {
          accountId: u.accountId,
          holderRound: u.holderRound,
          registrationRequestNo: u.registrationRequestNo ?? 0,
          registrationGrantNo: u.registrationGrantNo ?? 0,
          loginId: id,
          loginIdKey: loginIdKey(id),
          loginIdVersion: u.loginIdVersion ?? 0,
          codeHash: challengeCodeHash(challengeId, code),
          expiresAt: Timestamp.fromMillis(Date.now() + INITIAL_CODE_MINUTES * 60_000),
          attempts: 0,
          status: "pending",
          tokenExp: null,
          createdAt: FieldValue.serverTimestamp(),
        };
        // A resend makes a new challenge; the previous one is void.
        const voided = voidLoginProofs(tx, u, { checks: false });
        tx.create(initialChallengeRef(challengeId), doc);
        tx.update(userRef(u.accountId), { ...voided, currentInitialChallengeId: challengeId });
        enqueueMail(tx, {
          type: "initial_login_code",
          to: [{ kind: "address", email: id }],
          data: { code, minutes: INITIAL_CODE_MINUTES, challengeId, accountId: u.accountId, label: u.label },
        });
      });
      return answer;
    }),
);

/** Register-only token (9.2): not a Firebase token; usable only by the registration functions. */
export function signRegisterToken(c: Pick<InitialChallengeDoc, "accountId" | "holderRound" | "registrationRequestNo" | "loginIdVersion" | "registrationGrantNo">, challengeId: string, exp: number) {
  return signToken({ p: "register", exp, a: c.accountId, r: c.holderRound, n: c.registrationRequestNo, c: challengeId, v: c.loginIdVersion, g: c.registrationGrantNo });
}

/**
 * Everything a used/pending challenge must still satisfy (verify and submit): it is the account's current
 * challenge, the account is unregistered within its window and under the failure limit, holder round / request
 * number / grant / login id version unchanged, reservation two-way, policy and handover valid now.
 */
export function challengeStillValid(c: InitialChallengeDoc, challengeId: string, u: UserDoc | null, res: ReservationState, mode: ReturnType<typeof policyModeOf>): u is UserDoc {
  if (!u || u.accountId !== c.accountId) return false;
  if (u.currentInitialChallengeId !== challengeId) return false;
  if (u.status !== "unregistered") return false;
  if (Date.now() >= (u.initialLoginUntil?.toMillis() ?? 0)) return false;
  if ((u.initialLoginFailures ?? 0) >= LIMITS.initialLoginMaxFailures) return false;
  if (u.holderRound !== c.holderRound || (u.registrationRequestNo ?? 0) !== c.registrationRequestNo) return false;
  if ((u.registrationGrantNo ?? 0) !== c.registrationGrantNo || (u.loginIdVersion ?? 0) !== c.loginIdVersion) return false;
  if (u.loginId !== c.loginId || !res.holder || res.holder.accountId !== u.accountId) return false;
  if (registrationBlock(mode, u)) return false;
  return true;
}

export const verifyInitialLoginDef = defineCallable(
  { schema: z.object({ challengeId: z.string().min(1).max(64), code: z.string().max(12) }) },
  // Timing floor (9.2 같은 응답): a never-stored challenge id and a real one must answer in indistinguishable time,
  // or the latency would reveal whether initialLogin really sent a code.
  async (data, req) => withMinTime(VERIFY_INITIAL_MIN_MS, async () => {
    await hitLimits([
      { key: `initialVerify:ip:${clientIp(req)}`, max: 30, windowSeconds: 3600 },
      { key: `initialVerify:all`, max: 2000, windowSeconds: 86400 },
    ]);
    const code = data.code.trim();
    const ok = /^[A-Za-z0-9]{20}$/.test(data.challengeId) && /^\d{6}$/.test(code);
    const out = !ok
      ? null
      : await db.runTransaction(async (tx) => {
          const ref = initialChallengeRef(data.challengeId);
          const c = (await tx.get(ref)).data() as InitialChallengeDoc | undefined;
          if (!c) return null;
          const u = await getUserTx(tx, c.accountId);
          const res = await readReservationTx(tx, c.loginId);
          const mode = await readPolicyTx(tx);
          const valid = challengeStillValid(c, data.challengeId, u, res, mode);
          const matches = c.codeHash === challengeCodeHash(data.challengeId, code);
          if (c.status === "used") {
            // Lost response (9.2 확인 응답 유실): the same code returns the same token; attempts still count on a miss.
            if (!valid || (c.attempts ?? 0) >= INITIAL_CODE_MAX_ATTEMPTS || !c.tokenExp || c.tokenExp * 1000 <= Date.now()) return null;
            if (!matches) {
              tx.update(ref, { attempts: FieldValue.increment(1) });
              return null;
            }
            return { c, u: u!, exp: c.tokenExp };
          }
          if (c.status !== "pending" || !valid) return null;
          if (c.expiresAt.toMillis() <= Date.now() || (c.attempts ?? 0) >= INITIAL_CODE_MAX_ATTEMPTS) return null;
          if (!matches) {
            tx.update(ref, { attempts: FieldValue.increment(1) });
            tx.update(userRef(u!.accountId), { initialLoginFailures: FieldValue.increment(1) });
            return null;
          }
          const exp = expIn(REGISTER_TOKEN_HOURS / 24);
          tx.update(ref, { status: "used", usedAt: FieldValue.serverTimestamp(), tokenExp: exp });
          writeAudit(tx, { action: "initial_login.verify", actor: "claimant", target: `users/${c.accountId}`, details: { challengeId: data.challengeId, holderRound: c.holderRound, loginIdVersion: c.loginIdVersion } });
          return { c, u: u!, exp };
        });
    // Same answer for every failure (9.2).
    if (!out) denied("initial_code_invalid", "확인 코드가 맞지 않거나 시간이 지났습니다.");
    // The token is answered only after the consuming transaction committed.
    return {
      token: signRegisterToken(out.c, data.challengeId, out.exp),
      accountId: out.c.accountId,
      label: out.u.label,
      accountType: out.u.accountType,
      loginEmail: out.c.loginId,
      expiresAt: out.exp * 1000,
    };
  }),
);

// ---------- beforeSignIn (Identity Platform blocking function) ----------

/**
 * Refuses NEW password sign-ins whose Auth email is not the internal address of that uid, or whose login is
 * neither `active` nor `enrolling` (admin TOTP enrollment, before the op expires). Anonymous sign-ins pass.
 */
export async function beforeSignInHandler(event: Pick<AuthBlockingEvent, "data" | "additionalUserInfo" | "credential">) {
  const user = event.data;
  if (!user) throw new HttpsError("permission-denied", "login_blocked");
  const provider = event.additionalUserInfo?.providerId ?? event.credential?.providerId ?? null;
  const isAnonymous = !user.email && (user.providerData?.length ?? 0) === 0;
  if (isAnonymous && (provider === null || provider === "anonymous")) return;
  if (user.email !== loginEmailFor(user.uid)) throw new HttpsError("permission-denied", "login_blocked");
  const a = (await authAccountRef(user.uid).get()).data() as AuthAccount | undefined;
  if (a?.status === "active") return;
  if (a?.status === "enrolling" && (a.enrollingUntil?.toMillis() ?? 0) > Date.now()) return;
  throw new HttpsError("permission-denied", "login_blocked");
}

export const beforeSignIn = beforeUserSignedIn({ region: REGION }, (event) =>
  beforeSignInHandler(event),
);
