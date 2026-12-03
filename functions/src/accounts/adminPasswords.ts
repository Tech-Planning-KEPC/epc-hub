// Default password and admin password setting (design 9.14.2, 9.14.10 A and H):
//   adminGetDefaultPassword / adminSetDefaultPassword   view / change the default password (Secret Manager)
//   adminSetPasswords                                    same custom password or the default password for up to 50
//                                                        active chair/dept/finance accounts, per-account results
//   expireAdminSetPasswords (daily)                      retire admin-set logins past their 7-day deadline
//
// Never stored or logged: the default password value and the custom password (no batch doc, no op doc, no mail, no
// audit, no log). The batch doc keeps only the frozen target list, mode, pinned secret version and per-account
// outcomes. Transfer codes are returned once in the response; only their HMAC is kept (on the op and the new login).
import { z } from "zod";
import type { CallableRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { logger } from "firebase-functions/v2";
import { FieldPath, type Timestamp as Ts } from "firebase-admin/firestore";
import { defineCallable } from "../lib/callable";
import { db, FieldValue } from "../lib/firebase";
import { fail, invalid, precondition } from "../lib/errors";
import { writeAudit } from "../lib/audit";
import { LINK_SIGNING_KEY, randomDigits, sha256Hex } from "../lib/links";
import { passwordForceChangeOff } from "../lib/env";
import { loginGate, recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { defaultPasswordProblem, getDefaultPassword, readDefaultPasswordVersion, setDefaultPassword } from "../lib/defaultPassword";
import { REGION, TIME_ZONE } from "../shared/constants";
import type { AuthAccount } from "../shared/types";
import { normalizeAccountId, passwordProblem, userRef, type UserDoc } from "./model";
/** 9.14.2: recent re-auth (5 minutes, with TOTP for production admins via requireStaff). Same value as registration.ts. */
const REAUTH_SECONDS = 300;
import { opIdFor, requireRequestId, runAdminSetOp, type AdminSetOpInfo } from "./credentialOps";
import { ADMIN_SET_VALID_DAYS, transferCodeHashOf } from "./mustChangeFlow";
import { disableRetiredLogin } from "./revoke";

export const ADMIN_SET_MAX_ACCOUNTS = 50;
const TARGET_TYPES = new Set(["chair", "dept", "finance"]);
const CONCURRENCY = 4;

/** 9.14.2: the [보기] response must not be cached. Callables are POST, this is belt and braces. */
function noStore(req: CallableRequest) {
  const res = (req.rawRequest as unknown as { res?: { setHeader?: (k: string, v: string) => void; headersSent?: boolean } })?.res;
  try {
    if (res?.setHeader && !res.headersSent) res.setHeader("Cache-Control", "no-store");
  } catch {
    /* no response object (tests) */
  }
}

const adminSession = (req: CallableRequest) => requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
const actorOf = (s: StaffSession) => ({ accountId: s.accountId, authUid: s.uid });

// ---------- default password ----------

export const adminGetDefaultPasswordDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  noStore(req);
  const s = await adminSession(req);
  let r: { version: number; value: string };
  try {
    r = await getDefaultPassword();
  } catch {
    fail("unavailable", "default_password_unavailable", "기본 비밀번호를 읽지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
  }
  await writeAudit(null, { action: "default_password.view", actor: actorOf(s), target: "settings/accounts", details: { version: r.version } });
  return { value: r.value, version: r.version };
});

export const adminSetDefaultPasswordDef = defineCallable({ schema: z.object({ value: z.string().max(200) }) }, async (data, req) => {
  noStore(req);
  const s = await adminSession(req);
  const problem = defaultPasswordProblem(data.value);
  if (problem) invalid(problem, "기본 비밀번호는 6자 이상이어야 합니다.");
  let r: Awaited<ReturnType<typeof setDefaultPassword>>;
  try {
    r = await setDefaultPassword(data.value, actorOf(s));
  } catch (e) {
    if ((e as Error).message === "default_password_changed_concurrently") precondition("default_password_changed", "그사이 다른 관리자가 기본 비밀번호를 바꿨습니다. 다시 확인해 주세요.");
    fail("unavailable", "default_password_unavailable", "기본 비밀번호를 바꾸지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
  }
  await writeAudit(null, {
    action: "default_password.change",
    actor: actorOf(s),
    target: "settings/accounts",
    details: { version: r.version, previousVersion: r.previousVersion, previousDisabled: r.previousDisabled },
  });
  return { version: r.version };
});

// ---------- adminSetPasswords ----------

export type SetPwOutcome = "success" | "skipped" | "failed";
export interface SetPwResult {
  accountId: string;
  outcome: SetPwOutcome;
  reason?: string;
  /** Shown ONCE (first response only). Absent when mustChange is off (dev) or on a repeated request. */
  transferCode?: string;
}

interface BatchDoc {
  requestId: string;
  by: { accountId: string; authUid: string };
  mode: "custom" | "default";
  idsKey: string;
  accountIds: string[];
  targets: string[];
  defaultVersion: number | null;
  mustChange: boolean;
  mustChangeUntilMs: number | null;
  results: Record<string, { outcome: SetPwOutcome; reason?: string }>;
  status: "running" | "done";
  createdAt: unknown;
}

const batchRef = (adminAccountId: string, requestId: string) =>
  db.doc(`adminPasswordBatches/${sha256Hex(`adminpw|${adminAccountId}|${requestId}`).slice(0, 40)}`);

const reasonOf = (e: unknown) => {
  const d = (e as { details?: { reason?: unknown } })?.details;
  return typeof d?.reason === "string" ? d.reason : "error";
};

/** Skip reason for an account that is not a target (9.14.2 대상), or null. */
function skipReason(u: UserDoc | null): string | null {
  if (!u) return "account_not_found";
  if (u.accountType === "admin") return "admin_account";
  if (!TARGET_TYPES.has(u.accountType)) return "wrong_account_type";
  if (u.status !== "active") return `status_${u.status}`;
  return null;
}

const schema = z.object({
  accountIds: z.array(z.string().min(1).max(100)).min(1).max(ADMIN_SET_MAX_ACCOUNTS),
  mode: z.enum(["custom", "default"]),
  password: z.string().min(1).max(200).optional(),
  requestId: z.string().min(8).max(64),
});

export const adminSetPasswordsDef = defineCallable({ schema, options: { timeoutSeconds: 540, memory: "512MiB" } }, async (data, req) => {
  noStore(req);
  const s = await adminSession(req);
  const requestId = requireRequestId(data.requestId);
  const ids = [...new Set(data.accountIds.map((x) => normalizeAccountId(x) ?? x))];
  if (data.mode === "custom") {
    if (!data.password) invalid("password_required", "새 비밀번호를 넣어 주세요.");
    // Common rules here; "contains the account id" is per account (that account fails, the rest go on).
    const p = passwordProblem(data.password, "\u0000");
    if (p) invalid(p, "비밀번호 조건에 맞지 않습니다.");
  } else if (data.password !== undefined) {
    invalid("invalid_input");
  }
  const forceOff = passwordForceChangeOff();
  const idsKey = sha256Hex([...ids].sort().join(","));
  const ref = batchRef(s.accountId, requestId);

  // 9.14.10 H: freeze the target list and (default mode) the secret version at the start. A request id is used once.
  const start = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const existing = snap.data() as BatchDoc | undefined;
    if (existing) {
      if (existing.mode !== data.mode || existing.idsKey !== idsKey) invalid("request_conflict", "같은 요청 번호로 다른 내용을 보낼 수 없습니다. 새로 시작해 주세요.");
      return { replay: existing };
    }
    await recheckStaffInTx(tx, s);
    const version = data.mode === "default" ? await readDefaultPasswordVersion(tx) : null;
    const valid = ids.filter((id) => normalizeAccountId(id) === id);
    const users = valid.length ? await tx.getAll(...valid.map((id) => userRef(id))) : [];
    const results: BatchDoc["results"] = {};
    const targets: string[] = [];
    for (const id of ids) if (!valid.includes(id)) results[id] = { outcome: "skipped", reason: "account_not_found" };
    users.forEach((u, i) => {
      const why = skipReason(u.exists ? (u.data() as UserDoc) : null);
      if (why) results[valid[i]] = { outcome: "skipped", reason: why };
      else targets.push(valid[i]);
    });
    const doc: BatchDoc = {
      requestId,
      by: actorOf(s),
      mode: data.mode,
      idsKey,
      accountIds: ids,
      targets,
      defaultVersion: version,
      mustChange: !forceOff,
      mustChangeUntilMs: forceOff ? null : Date.now() + ADMIN_SET_VALID_DAYS * 86400_000,
      results,
      status: "running",
      createdAt: FieldValue.serverTimestamp(),
    };
    tx.create(ref, doc);
    return { fresh: doc };
  });

  if ("replay" in start) {
    // Same request again (lost response or double press): report only. Nothing is set again; transfer codes are not
    // shown again; accounts without a recorded result must be redone with a NEW request (9.14.10 H).
    const b = start.replay!;
    return {
      results: b.accountIds.map((id): SetPwResult => ({ accountId: id, ...(b.results[id] ?? { outcome: "failed", reason: "not_finished" }) })),
      mustChange: b.mustChange,
      mustChangeUntil: b.mustChangeUntilMs,
      repeated: true,
    };
  }
  const b = start.fresh!;

  let password: string;
  if (data.mode === "custom") password = data.password!;
  else {
    try {
      password = (await getDefaultPassword(b.defaultVersion!)).value;
    } catch {
      await ref.update({ status: "done", doneAt: FieldValue.serverTimestamp() });
      fail("unavailable", "default_password_unavailable", "기본 비밀번호를 읽지 못했습니다. 새로 시작해 주세요.");
    }
  }

  const codes = new Map<string, string>();
  const queue = [...b.targets];
  async function worker() {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      const opId = opIdFor("admin_set", id, requestId);
      const code = b.mustChange ? randomDigits(8) : null;
      const info: AdminSetOpInfo = {
        by: b.by,
        batchId: requestId,
        mode: b.mode,
        defaultVersion: b.defaultVersion,
        mustChange: b.mustChange,
        mustChangeUntilMs: b.mustChangeUntilMs,
        transferCodeHash: code ? transferCodeHashOf(opId, code) : null,
      };
      let r: { outcome: SetPwOutcome; reason?: string };
      try {
        // Custom value: 9.5 rules per account (contains its id). The default value only needs 6+ (9.14.2).
        const p = b.mode === "custom" ? passwordProblem(password, id) : null;
        if (p) r = { outcome: "failed", reason: p };
        else {
          await runAdminSetOp(s, id, info, password);
          r = { outcome: "success" };
          if (code) codes.set(id, code);
        }
      } catch (e) {
        const reason = reasonOf(e);
        r = { outcome: reason === "account_not_active" || reason === "admin_account" ? "skipped" : "failed", reason };
      }
      b.results[id] = r;
      await ref.update(new FieldPath("results", id), r).catch(() => undefined);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker()));
  password = "";

  const results: SetPwResult[] = b.accountIds.map((id) => {
    const r = b.results[id] ?? { outcome: "failed" as const, reason: "not_finished" };
    return { accountId: id, ...r, ...(codes.has(id) ? { transferCode: codes.get(id)! } : {}) };
  });
  const count = (o: SetPwOutcome) => results.filter((r) => r.outcome === o).length;
  await ref.update({ status: "done", doneAt: FieldValue.serverTimestamp() });
  await writeAudit(null, {
    action: "account.admin_set_passwords",
    actor: actorOf(s),
    details: { mode: b.mode, defaultVersion: b.defaultVersion, requestId, success: count("success"), skipped: count("skipped"), failed: count("failed") },
  });
  return { results, mustChange: b.mustChange, mustChangeUntil: b.mustChangeUntilMs, repeated: false };
});

// ---------- expireAdminSetPasswords ----------

/**
 * 9.14.2 유효 기간: an admin-set login not changed within 7 days is retired. The account stays active with its
 * assignments; it just has no login until an admin sets a password again. Login and every call already refuse an
 * expired login (lib/session loginGate); this job is the cleanup. Nothing happens with PASSWORD_FORCE_CHANGE=off.
 */
export async function runExpireAdminSetPasswords(nowMs = Date.now()): Promise<{ retired: string[] }> {
  if (passwordForceChangeOff()) return { retired: [] };
  // Two equality filters: served by single-field indexes; the deadline is compared here.
  const snap = await db.collection("authAccounts").where("origin", "==", "admin_set").where("status", "==", "active").get();
  const retired: string[] = [];
  for (const d of snap.docs) {
    const a = d.data() as AuthAccount;
    if (loginGate(a, nowMs) !== "expired") continue;
    const done = await db.runTransaction(async (tx) => {
      const cur = (await tx.get(d.ref)).data() as AuthAccount | undefined;
      const u = cur ? ((await tx.get(userRef(cur.accountId))).data() as UserDoc | undefined) : undefined;
      if (!cur || cur.status !== "active" || loginGate(cur, nowMs) !== "expired") return false;
      tx.set(
        d.ref,
        { status: "retired", retiredAt: FieldValue.serverTimestamp(), needsAuthDisable: true, retiredFor: "admin_set_expired", transferCodeHash: null, mustChangeCode: null, adminSetMac: null },
        { merge: true },
      );
      if (u && u.authUid === d.id) tx.update(userRef(u.accountId), { authUid: null });
      writeAudit(tx, {
        action: "credential.admin_set_expired",
        actor: "system",
        target: `users/${cur.accountId}`,
        details: { authUid: d.id, mustChangeUntil: (cur.mustChangeUntil as Ts | null | undefined)?.toMillis?.() ?? null },
      });
      return true;
    });
    if (done) {
      retired.push(d.id);
      await disableRetiredLogin(d.id).catch(() => undefined); // cleanupAuthAccounts retries needsAuthDisable
    }
  }
  return { retired };
}

// 1.20 (7.5.1 E): runs as the "adminSetPasswords" step of cleanupJobs. TODO(1.20 F step 3): delete this schedule in
// the follow-up deploy (jobs/transition.ts); until then it is a no-op so the step never runs under two schedulers.
export const expireAdminSetPasswords = onSchedule(
  { region: REGION, timeZone: TIME_ZONE, timeoutSeconds: 60, schedule: "every day 03:45" },
  async () => {
    logger.info("expireAdminSetPasswords: no-op, runs as a cleanupJobs step since 1.20");
  },
);
