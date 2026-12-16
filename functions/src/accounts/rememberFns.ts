// 9.10.2 D 로그인 기기 기억 callables: rememberDevice (D1), rebindDevice (D2), releaseDevices (D3, D4),
// listRememberedDevices (D5), adminReleaseDevices (D6). Response codes and screen behaviour: design 9.10.2 G.
//
// Every response of D1-D3 (success and failure) carries `sessionUntil` (ms) of the calling session when that session
// is still valid; a refused session gets the C refusal code instead (session_expired, remember_expired,
// session_released, login_not_active + retiredFor) from requireStaff / recheckStaffLoginInTx.
import { z } from "zod";
import type { QueryDocumentSnapshot, Transaction } from "firebase-admin/firestore";
import type { FunctionsErrorCode } from "firebase-functions/v2/https";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { denied, fail, invalid, notFound, precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { writeAudit } from "../lib/audit";
import { sha256Hex } from "../lib/links";
import { judgeSession, recheckStaffLoginInTx, requireStaff, type StaffSession } from "../lib/session";
import { isValidReason } from "../shared/claimRules";
import { isValidDateString } from "../shared/time";
import type { AuthAccount } from "../shared/types";
import { authAccountRef, committeeOfScope, getUserTx, requireAccountId, type UserDoc } from "./model";
import {
  cleanLabel,
  DEVICE_ID_RE,
  deviceRef,
  endAllSessionsTx,
  endDeviceDoc,
  endRequestRef,
  expiryFor,
  HASH_RE,
  isActiveDevice,
  lastDayRange,
  readOpenDevicesTx,
  readRememberSwitch,
  REMEMBER,
  REQUEST_KEY_RE,
  SECRET_RE,
  setRememberKey,
  signalSessionsChanged,
  tsMs,
  devicesCol,
  type DeviceDoc,
  type EndRequestDoc,
  type EndRequestKind,
  type RememberSwitch,
} from "./remember";

// ---------- helpers ----------

/** Fail with a remember code and the calling session's end (G: every D1-D3 response carries sessionUntil). */
function rfail(reason: string, sessionUntil: number | null, extra: Record<string, unknown> = {}, code: FunctionsErrorCode = "failed-precondition"): never {
  return fail(code, reason, undefined, { sessionUntil, ...extra });
}

const requireSwitch = (sw: RememberSwitch, allowed: RememberSwitch[], sessionUntil: number | null) => {
  if (!allowed.includes(sw)) rfail("remember_disabled", sessionUntil, { rememberDevice: sw });
};

const reauthStale = (s: StaffSession, nowMs = Date.now()) => nowMs / 1000 - s.authTime > REMEMBER.recentAuthSeconds;

/** Judge the calling session against a login doc with some keys changed (end marks / deletions) by this call. */
function sessionUntilAfter(a: AuthAccount, authTime: number, changes: Map<string, Timestamp | null>, nowMs = Date.now()): number | null {
  const map: Record<string, Timestamp> = { ...((a.rememberUntil ?? {}) as Record<string, Timestamp>) };
  for (const [k, v] of changes) {
    if (v === null) delete map[k];
    else map[k] = v;
  }
  const v = judgeSession({ ...a, rememberUntil: map }, authTime, nowMs);
  return v.ok ? v.sessionUntilMs : null;
}

const limit = (name: string, s: StaffSession, max: number) => hitLimits([{ key: `${name}:acct:${s.accountId}`, max, windowSeconds: 3600 }]);

const deviceIdSchema = z.string().regex(DEVICE_ID_RE);
const requestIdSchema = z.string().regex(REQUEST_KEY_RE);

// ---------- D1 rememberDevice ----------

const rememberSchema = z.object({
  deviceId: deviceIdSchema,
  secretHash: z.string().regex(HASH_RE),
  requestKey: z.string().regex(REQUEST_KEY_RE),
  lastDay: z.string().max(10),
  label: z.string().max(400).optional().nullable(),
});

export type RememberInput = z.infer<typeof rememberSchema>;
export interface RememberResult {
  expiresAt: number;
  authTimeKey: number;
  sessionUntil: number;
}

export async function rememberDevice(s: StaffSession, input: RememberInput): Promise<RememberResult> {
  const ref = deviceRef(s.uid, input.deviceId);
  const isRetry = (d: DeviceDoc | undefined): boolean =>
    !!d && d.requestKey === input.requestKey && d.secretHash === input.secretHash && d.authTimeKey === s.authTime && isActiveDevice(d);
  const okOf = (d: DeviceDoc): RememberResult => ({ expiresAt: tsMs(d.expiresAt)!, authTimeKey: s.authTime, sessionUntil: tsMs(d.expiresAt)! });

  // 재시도 먼저 확인 (reads only): no 5-minute rule, no switch.
  const cur = (await ref.get()).data() as DeviceDoc | undefined;
  if (isRetry(cur)) return { ...okOf(cur!), sessionUntil: s.sessionUntilMs };

  if (s.accountType === "admin") rfail("remember_not_allowed", s.sessionUntilMs);
  if (reauthStale(s)) rfail("reauth_required", s.sessionUntilMs, {}, "unauthenticated");
  const range = lastDayRange(s.authTime);
  if (!isValidDateString(input.lastDay) || input.lastDay < range.min || input.lastDay > range.max) {
    rfail("last_day_out_of_range", s.sessionUntilMs, { min: range.min, max: range.max }, "invalid-argument");
  }
  const expiresAt = Timestamp.fromMillis(expiryFor(s.authTime, input.lastDay));
  const label = cleanLabel(input.label);

  return db.runTransaction(async (tx) => {
    // ---- reads ----
    const { a, sessionUntilMs } = await recheckStaffLoginInTx(tx, s);
    const sw = await readRememberSwitch(tx);
    const dSnap = await tx.get(ref);
    const open = await readOpenDevicesTx(tx, s.uid);
    const d = dSnap.data() as DeviceDoc | undefined;
    // ---- checks ----
    if (isRetry(d)) return { ...okOf(d!), sessionUntil: sessionUntilMs };
    requireSwitch(sw, ["on"], sessionUntilMs);
    if (reauthStale(s)) rfail("reauth_required", sessionUntilMs, {}, "unauthenticated");
    // Same deviceId already there (not this retry): ended (or past its expiry, e.g. a cancel mark) -> device_ended.
    if (d) rfail(isActiveDevice(d) ? "remember_conflict" : "device_ended", sessionUntilMs);
    const k = String(s.authTime);
    // A key for this second already exists (another same-second session's key or an end mark): this session follows it.
    if (Object.prototype.hasOwnProperty.call(a.rememberUntil ?? {}, k)) rfail("remember_conflict", sessionUntilMs);

    // ---- writes ----
    const nowMs = Date.now();
    const now = Timestamp.fromMillis(nowMs);
    const active = open
      .filter((x) => isActiveDevice(x.data() as DeviceDoc, nowMs))
      .sort((x, y) => (tsMs(x.get("createdAt")) ?? 0) - (tsMs(y.get("createdAt")) ?? 0));
    const replaced: QueryDocumentSnapshot[] = [];
    while (active.length - replaced.length >= REMEMBER.maxActiveDevices) replaced.push(active[replaced.length]);
    const authRef = authAccountRef(s.uid);
    const endedKeys = new Set<number>();
    for (const r of replaced) {
      endDeviceDoc(tx, r.ref, "replaced", now);
      const key = r.get("authTimeKey");
      if (typeof key === "number" && !endedKeys.has(key)) {
        endedKeys.add(key);
        setRememberKey(tx, authRef, key, now);
      }
    }
    if (replaced.length) signalSessionsChanged(tx, s.accountId);
    const doc: DeviceDoc = {
      deviceId: input.deviceId,
      uid: s.uid,
      secretHash: input.secretHash,
      requestKey: input.requestKey,
      label,
      lastDay: input.lastDay,
      createdAt: now,
      expiresAt,
      authTimeKey: s.authTime,
      endedAt: null,
      endReason: null,
    };
    tx.set(ref, doc);
    setRememberKey(tx, authRef, k, expiresAt);
    writeAudit(tx, {
      action: "remember_register",
      actor: { accountId: s.accountId, authUid: s.uid },
      target: `users/${s.accountId}`,
      details: { deviceId: input.deviceId, lastDay: input.lastDay, expiresAt: expiresAt.toMillis(), replaced: replaced.map((r) => r.id) },
    });
    return { expiresAt: expiresAt.toMillis(), authTimeKey: s.authTime, sessionUntil: expiresAt.toMillis() };
  });
}

export const rememberDeviceDef = defineCallable({ schema: rememberSchema }, async (data, req) => {
  const s = await requireStaff(req);
  await limit("rememberDevice", s, 20);
  return rememberDevice(s, data);
});

// ---------- D2 rebindDevice ----------

const rebindSchema = z.object({
  deviceId: deviceIdSchema,
  secret: z.string().regex(SECRET_RE),
  fromAuthTime: z.number().int().min(0),
});

export async function rebindDevice(s: StaffSession, input: z.infer<typeof rebindSchema>): Promise<RememberResult> {
  const ref = deviceRef(s.uid, input.deviceId);
  const secretHash = sha256Hex(input.secret);
  const isBound = (d: DeviceDoc | undefined): boolean => !!d && isActiveDevice(d) && d.secretHash === secretHash && d.authTimeKey === s.authTime;
  const okOf = (d: DeviceDoc, sessionUntil: number): RememberResult => ({ expiresAt: tsMs(d.expiresAt)!, authTimeKey: s.authTime, sessionUntil });

  // 재시도 먼저 확인 (reads only): already bound to this auth_time -> success without the 5-minute rule or the switch.
  const cur = (await ref.get()).data() as DeviceDoc | undefined;
  if (isBound(cur)) return okOf(cur!, s.sessionUntilMs);
  if (s.accountType === "admin") rfail("remember_not_allowed", s.sessionUntilMs);
  if (reauthStale(s)) rfail("reauth_required", s.sessionUntilMs, {}, "unauthenticated");

  return db.runTransaction(async (tx) => {
    const { a, sessionUntilMs } = await recheckStaffLoginInTx(tx, s);
    const sw = await readRememberSwitch(tx);
    const d = (await tx.get(ref)).data() as DeviceDoc | undefined;
    if (isBound(d)) return okOf(d!, sessionUntilMs);
    requireSwitch(sw, ["on"], sessionUntilMs);
    if (reauthStale(s)) rfail("reauth_required", sessionUntilMs, {}, "unauthenticated");
    if (!d || d.secretHash !== secretHash || d.uid !== s.uid) rfail("device_mismatch", sessionUntilMs);
    if (!isActiveDevice(d)) rfail("device_ended", sessionUntilMs);
    // Forward only: the device must still be on the expected previous key, and that key must be older than ours.
    if (d.authTimeKey !== input.fromAuthTime || (d.authTimeKey ?? 0) >= s.authTime) {
      rfail("rebind_stale", sessionUntilMs, { authTimeKey: d.authTimeKey });
    }
    const k = String(s.authTime);
    if (Object.prototype.hasOwnProperty.call(a.rememberUntil ?? {}, k)) rfail("remember_conflict", sessionUntilMs);
    // ---- writes ----
    const now = Timestamp.now();
    const authRef = authAccountRef(s.uid);
    setRememberKey(tx, authRef, k, d.expiresAt!);
    setRememberKey(tx, authRef, d.authTimeKey!, now);
    tx.update(ref, { authTimeKey: s.authTime });
    signalSessionsChanged(tx, s.accountId);
    return okOf(d, tsMs(d.expiresAt)!);
  });
}

export const rebindDeviceDef = defineCallable({ schema: rebindSchema }, async (data, req) => {
  const s = await requireStaff(req);
  await limit("rebindDevice", s, 20);
  return rebindDevice(s, data);
});

// ---------- D3 releaseDevices (and D4 logout) ----------

const releaseSchema = z.object({
  items: z
    .array(z.object({ deviceId: deviceIdSchema, expectAuthTime: z.number().int().min(0).optional().nullable() }))
    .max(100)
    .optional(),
  reason: z.enum(["released", "logout", "undo_register"]).optional(),
  all: z.literal(true).optional(),
  prepare: z.literal(true).optional(),
  requestId: requestIdSchema.optional(),
});

export type ItemResult = "ended" | "already_ended" | "not_mine" | "moved" | "cancel_marked";

function cancelMarkDoc(uid: string, deviceId: string, now: Timestamp): DeviceDoc {
  return {
    deviceId,
    uid,
    secretHash: null,
    requestKey: null,
    label: null,
    lastDay: null,
    createdAt: now,
    expiresAt: null,
    authTimeKey: null,
    endedAt: now,
    endReason: "register_cancelled",
  };
}

/** A device id registered under ANOTHER login (collection group lookup; transaction read). */
async function ownedByOtherTx(tx: Transaction, uid: string, deviceId: string): Promise<boolean> {
  const snap = await tx.get(db.collectionGroup("devices").where("deviceId", "==", deviceId).limit(5));
  return snap.docs.some((d) => d.get("uid") !== uid);
}

async function releaseItems(s: StaffSession, items: { deviceId: string; expectAuthTime?: number | null }[], reason: "released" | "logout") {
  const seen = new Set<string>();
  const list = items.filter((i) => (seen.has(i.deviceId) ? false : (seen.add(i.deviceId), true)));
  return db.runTransaction(async (tx) => {
    // ---- reads ----
    const { a, sessionUntilMs } = await recheckStaffLoginInTx(tx, s);
    const sw = await readRememberSwitch(tx);
    requireSwitch(sw, ["on", "paused"], sessionUntilMs);
    const snaps = await Promise.all(list.map((i) => tx.get(deviceRef(s.uid, i.deviceId))));
    const other = await Promise.all(list.map((i, n) => (snaps[n].exists ? Promise.resolve(false) : ownedByOtherTx(tx, s.uid, i.deviceId))));
    // ---- decide ----
    const nowMs = Date.now();
    const now = Timestamp.fromMillis(nowMs);
    const results: { deviceId: string; result: ItemResult; authTimeKey?: number | null }[] = [];
    const endedKeys = new Map<string, Timestamp | null>();
    const ended: { deviceId: string; lastDay: string | null }[] = [];
    list.forEach((item, n) => {
      const snap = snaps[n];
      const d = snap.data() as DeviceDoc | undefined;
      if (!d) {
        if (other[n]) {
          results.push({ deviceId: item.deviceId, result: "not_mine" });
          return;
        }
        // Not registered (yet): leave a cancel mark so a late D1 is refused with device_ended.
        tx.set(snap.ref, cancelMarkDoc(s.uid, item.deviceId, now));
        results.push({ deviceId: item.deviceId, result: "cancel_marked" });
        return;
      }
      if (!isActiveDevice(d, nowMs)) {
        results.push({ deviceId: item.deviceId, result: "already_ended" });
        return;
      }
      if (item.expectAuthTime !== undefined && item.expectAuthTime !== null && d.authTimeKey !== item.expectAuthTime) {
        results.push({ deviceId: item.deviceId, result: "moved", authTimeKey: d.authTimeKey });
        return;
      }
      endDeviceDoc(tx, snap.ref, reason, now);
      if (typeof d.authTimeKey === "number") endedKeys.set(String(d.authTimeKey), now);
      ended.push({ deviceId: item.deviceId, lastDay: d.lastDay });
      results.push({ deviceId: item.deviceId, result: "ended" });
    });
    // ---- writes ----
    const authRef = authAccountRef(s.uid);
    for (const k of endedKeys.keys()) setRememberKey(tx, authRef, k, now);
    if (ended.length) {
      signalSessionsChanged(tx, s.accountId);
      writeAudit(tx, {
        action: reason === "logout" ? "remember_logout_release" : "remember_release",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `users/${s.accountId}`,
        details: { devices: ended },
      });
    }
    return { results, sessionUntil: sessionUntilAfter(a, s.authTime, endedKeys, nowMs) };
  });
}

async function undoRegister(s: StaffSession, deviceId: string) {
  return db.runTransaction(async (tx) => {
    const { a, sessionUntilMs } = await recheckStaffLoginInTx(tx, s);
    const sw = await readRememberSwitch(tx);
    requireSwitch(sw, ["on", "paused"], sessionUntilMs);
    const ref = deviceRef(s.uid, deviceId);
    const d = (await tx.get(ref)).data() as DeviceDoc | undefined;
    const nowMs = Date.now();
    const now = Timestamp.fromMillis(nowMs);
    const none = new Map<string, Timestamp | null>();
    if (!d) {
      tx.set(ref, cancelMarkDoc(s.uid, deviceId, now));
      return { result: "ok" as const, sessionUntil: sessionUntilMs };
    }
    if (!isActiveDevice(d, nowMs)) return { result: "device_ended" as const, sessionUntil: sessionUntilAfter(a, s.authTime, none, nowMs) };
    const k = String(s.authTime);
    const stored = tsMs((a.rememberUntil ?? {})[k]);
    if (d.authTimeKey !== s.authTime || stored === null || stored !== tsMs(d.expiresAt)) {
      return { result: "remember_conflict" as const, authTimeKey: d.authTimeKey, sessionUntil: sessionUntilMs };
    }
    // Delete the key (no end mark): this session goes back to its 30-day judgment. Not a session end, so no signal,
    // unless that 30-day judgment has already passed (then this write does end the session).
    const after = sessionUntilAfter(a, s.authTime, new Map([[k, null]]), nowMs);
    setRememberKey(tx, authAccountRef(s.uid), k, FieldValue.delete());
    endDeviceDoc(tx, ref, "register_cancelled", now);
    if (after === null) signalSessionsChanged(tx, s.accountId);
    writeAudit(tx, {
      action: "remember_release",
      actor: { accountId: s.accountId, authUid: s.uid },
      target: `users/${s.accountId}`,
      details: { devices: [{ deviceId, lastDay: d.lastDay }], undo: true },
    });
    return { result: "ok" as const, sessionUntil: after };
  });
}

// ---------- end requests (D3 all, D6) ----------

interface RequestExpect {
  kind: EndRequestKind;
  targetAccountId: string;
  targetUid: string;
  byAccountId: string;
}

const sameRequest = (r: EndRequestDoc, e: RequestExpect) =>
  r.kind === e.kind && r.targetAccountId === e.targetAccountId && r.targetUid === e.targetUid && r.byAccountId === e.byAccountId;

/** Prepare (D3 all / D6): create the request record, or return the same one (resend); a different one -> request_mismatch. */
function prepareRequestTx(tx: Transaction, ref: FirebaseFirestore.DocumentReference, cur: EndRequestDoc | undefined, s: StaffSession, e: RequestExpect, reason: string | null, sessionUntil: number | null) {
  if (cur) {
    if (!sameRequest(cur, e)) rfail("request_mismatch", sessionUntil);
    return { state: cur.state, issuedAt: tsMs(cur.issuedAt), endedAt: tsMs(cur.endedAt) };
  }
  tx.set(ref, {
    kind: e.kind,
    state: "issued",
    issuedAt: FieldValue.serverTimestamp(),
    byAccountId: s.accountId,
    byUid: s.uid,
    byAuthTime: s.authTime,
    targetAccountId: e.targetAccountId,
    targetUid: e.targetUid,
    reason,
    endedAt: null,
  });
  return { state: "issued" as const, issuedAt: null, endedAt: null };
}

type ExecDecision = { kind: "done"; endedAt: number | null } | { kind: "expire" } | { kind: "expired" } | { kind: "run" };

/** Execution order ①-④ of D3 all (D6 checks role and scope before this). */
function decideExecution(cur: EndRequestDoc | undefined, s: StaffSession, e: RequestExpect, sessionUntil: number | null, nowMs = Date.now()): ExecDecision {
  if (!cur) rfail("request_unknown", sessionUntil); // ①
  if (!sameRequest(cur, e)) rfail("request_mismatch", sessionUntil); // ②
  if (cur.byUid !== s.uid) rfail("request_session_changed", sessionUntil); // ②-1 (lookup and execution)
  if (cur.state === "done") return { kind: "done", endedAt: tsMs(cur.endedAt) }; // ③ result only, no write
  if (cur.byAuthTime !== s.authTime) rfail("request_session_changed", sessionUntil); // ③-1 (execution only)
  if (cur.state === "expired") return { kind: "expired" }; // ④
  const issued = tsMs(cur.issuedAt) ?? 0;
  if (nowMs - issued > REMEMBER.endRequestMinutes * 60_000) return { kind: "expire" };
  return { kind: "run" };
}

async function finishExecution(r: { decision: ExecDecision; sessionUntil: number | null }, ref: FirebaseFirestore.DocumentReference) {
  if (r.decision.kind === "expire" || r.decision.kind === "expired") rfail("request_expired", r.sessionUntil);
  let endedAt = r.decision.kind === "done" ? r.decision.endedAt : null;
  if (endedAt === null) endedAt = tsMs((await ref.get()).get("endedAt"));
  return { state: "done" as const, endedAt };
}

async function releaseAll(s: StaffSession, requestId: string, prepare: boolean) {
  const ref = endRequestRef(s.uid, requestId);
  const e: RequestExpect = { kind: "all", targetAccountId: s.accountId, targetUid: s.uid, byAccountId: s.accountId };
  if (prepare) {
    const r = await db.runTransaction(async (tx) => {
      const { sessionUntilMs } = await recheckStaffLoginInTx(tx, s);
      const sw = await readRememberSwitch(tx);
      const cur = (await tx.get(ref)).data() as EndRequestDoc | undefined;
      requireSwitch(sw, ["on", "paused"], sessionUntilMs);
      return { ...prepareRequestTx(tx, ref, cur, s, e, null, sessionUntilMs), sessionUntil: sessionUntilMs };
    });
    const issuedAt = r.issuedAt ?? tsMs((await ref.get()).get("issuedAt"));
    return { requestId, state: r.state, issuedAt, endedAt: r.endedAt, sessionUntil: r.sessionUntil };
  }
  const r = await db.runTransaction(async (tx) => {
    const { sessionUntilMs } = await recheckStaffLoginInTx(tx, s);
    const sw = await readRememberSwitch(tx);
    const cur = (await tx.get(ref)).data() as EndRequestDoc | undefined;
    const open = await readOpenDevicesTx(tx, s.uid);
    requireSwitch(sw, ["on", "paused"], sessionUntilMs);
    const decision = decideExecution(cur, s, e, sessionUntilMs);
    if (decision.kind === "expire") tx.update(ref, { state: "expired" });
    if (decision.kind === "run") {
      const ended = endAllSessionsTx(tx, s.uid, s.accountId, open, "released_all");
      tx.update(ref, { state: "done", endedAt: FieldValue.serverTimestamp() });
      writeAudit(tx, {
        action: "remember_release_all",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `users/${s.accountId}`,
        details: { requestId, deviceIds: ended },
      });
    }
    return { decision, sessionUntil: decision.kind === "run" ? null : sessionUntilMs };
  });
  return { requestId, ...(await finishExecution(r, ref)) };
}

export const releaseDevicesDef = defineCallable({ schema: releaseSchema }, async (data, req) => {
  const s = await requireStaff(req);
  await limit("releaseDevices", s, 30);
  if (data.all) {
    if (!data.requestId) invalid("invalid_request_id");
    if (data.items) invalid("invalid_input");
    return releaseAll(s, data.requestId, !!data.prepare);
  }
  if (!data.items || data.items.length === 0) invalid("invalid_input");
  if (data.items.length > REMEMBER.maxItems) invalid("too_many_items", `한 번에 ${REMEMBER.maxItems}개까지 해제할 수 있습니다.`, { max: REMEMBER.maxItems });
  if (data.reason === "undo_register") {
    if (data.items.length !== 1) invalid("undo_single_item");
    return undoRegister(s, data.items[0].deviceId);
  }
  return releaseItems(s, data.items, data.reason ?? "released");
});

// ---------- D5 listRememberedDevices ----------

export const listRememberedDevicesDef = defineCallable({ schema: z.object({}).passthrough() }, async (_data, req) => {
  const s = await requireStaff(req);
  await limit("listRememberedDevices", s, 30);
  const sw = await readRememberSwitch();
  requireSwitch(sw, ["on", "paused"], s.sessionUntilMs);
  const nowMs = Date.now();
  const snap = await devicesCol(s.uid).where("endedAt", "==", null).get();
  const devices = snap.docs
    .map((d) => d.data() as DeviceDoc)
    .filter((d) => isActiveDevice(d, nowMs))
    .sort((x, y) => (tsMs(y.createdAt) ?? 0) - (tsMs(x.createdAt) ?? 0))
    .map((d) => ({
      deviceId: d.deviceId,
      label: d.label,
      createdAt: tsMs(d.createdAt),
      expiresAt: tsMs(d.expiresAt),
      lastDay: d.lastDay,
      authTimeKey: d.authTimeKey,
      current: d.authTimeKey === s.authTime,
    }));
  return { devices, sessionUntil: s.sessionUntilMs, rememberDevice: sw };
});

// ---------- D6 adminReleaseDevices ----------

const adminReleaseSchema = z.object({
  prepare: z.literal(true).optional(),
  accountId: z.string().max(100),
  expectAuthUid: z.string().min(1).max(128),
  requestId: requestIdSchema,
  reason: z.string().max(500).optional(),
});

/** 9.14.3 초기화 범위: admin -> any other account; chair -> dept accounts of its own committee. */
function assertReleaseScope(s: StaffSession, actor: UserDoc, target: UserDoc | null) {
  if (!target) notFound("account_not_found");
  if (target.accountId === s.accountId) precondition("self_action", "자기 계정에는 할 수 없습니다.");
  if (s.accountType === "admin" && actor.accountType === "admin") return;
  if (s.accountType === "chair" && actor.accountType === "chair" && actor.scopeCode) {
    if (target.accountType === "dept" && committeeOfScope(target.scopeCode) === actor.scopeCode) return;
  }
  denied("forbidden", "이 계정의 기기를 로그아웃할 권한이 없습니다.");
}

export const adminReleaseDevicesDef = defineCallable({ schema: adminReleaseSchema }, async (data, req) => {
  const accountId = requireAccountId(data.accountId);
  const prepare = !!data.prepare;
  // Re-auth and reason are checked at prepare only; execution is bound to the record (a resend is not re-blocked).
  const s = await requireStaff(req, { types: ["admin", "chair"], ...(prepare ? { recentAuthSeconds: 300 } : {}) });
  const reason = (data.reason ?? "").trim();
  if (prepare && !isValidReason(reason)) invalid("reason_required", "사유를 5자 이상 적어 주세요.");
  const ref = endRequestRef(data.expectAuthUid, data.requestId);
  const e: RequestExpect = { kind: "admin", targetAccountId: accountId, targetUid: data.expectAuthUid, byAccountId: s.accountId };

  if (prepare) {
    const r = await db.runTransaction(async (tx) => {
      const { u: actor } = await recheckStaffLoginInTx(tx, s);
      const sw = await readRememberSwitch(tx);
      const target = await getUserTx(tx, accountId);
      const cur = (await tx.get(ref)).data() as EndRequestDoc | undefined;
      requireSwitch(sw, ["on", "paused"], null);
      assertReleaseScope(s, actor as UserDoc, target);
      if (cur) return prepareRequestTx(tx, ref, cur, s, e, reason, null);
      if (target!.authUid !== data.expectAuthUid) precondition("target_changed", "담당자가 바뀌었습니다.");
      return prepareRequestTx(tx, ref, cur, s, e, reason, null);
    });
    const issuedAt = r.issuedAt ?? tsMs((await ref.get()).get("issuedAt"));
    return { requestId: data.requestId, state: r.state, issuedAt, endedAt: r.endedAt };
  }

  const r = await db.runTransaction(async (tx) => {
    const { u: actor } = await recheckStaffLoginInTx(tx, s);
    const sw = await readRememberSwitch(tx);
    const target = await getUserTx(tx, accountId);
    const cur = (await tx.get(ref)).data() as EndRequestDoc | undefined;
    const targetLogin = (await tx.get(authAccountRef(data.expectAuthUid))).data() as AuthAccount | undefined;
    const open = await readOpenDevicesTx(tx, data.expectAuthUid);
    requireSwitch(sw, ["on", "paused"], null);
    // Current role and scope first (requester and target as linked now), then the record (D3 ①-④).
    assertReleaseScope(s, actor as UserDoc, target);
    const decision = decideExecution(cur, s, e, null);
    if (decision.kind === "expire") tx.update(ref, { state: "expired" });
    if (decision.kind === "run") {
      if (target!.authUid !== data.expectAuthUid || !targetLogin) precondition("target_changed", "담당자가 바뀌었습니다.");
      const ended = endAllSessionsTx(tx, data.expectAuthUid, accountId, open, "admin_released");
      tx.update(ref, { state: "done", endedAt: FieldValue.serverTimestamp() });
      writeAudit(tx, {
        action: "remember_admin_release",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `users/${accountId}`,
        reason: cur!.reason,
        details: { requestId: data.requestId, endedAuthUid: data.expectAuthUid, deviceIds: ended },
      });
    }
    return { decision, sessionUntil: null };
  });
  return { requestId: data.requestId, ...(await finishExecution(r, ref)) };
});
