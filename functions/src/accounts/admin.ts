// Admin account screens (8.2 계정 관리): bulk create, add finance/admin accounts, list/detail, reissue (9.3), audit list.
import { z } from "zod";
import type { Timestamp } from "firebase-admin/firestore";
import { defineCallable } from "../lib/callable";
import { db, Timestamp as Ts } from "../lib/firebase";
import { invalid, notFound, precondition } from "../lib/errors";
import { loginGate, recheckStaffInTx, requireStaff } from "../lib/session";
import type { AuthAccount } from "../shared/types";
import { writeAudit } from "../lib/audit";
import { newAccountDoc } from "./contract";
import { ensureAccounts, specsFromFirestore } from "./create";
import { labelFor, notifyEmailsCol, requireAccountId, userRef, type RegistrationRequestDoc, type UserDoc } from "./model";
import { REAUTH_SECONDS } from "./registration";
import { defaultLoginId, handoverValid, isTemporaryLoginId, loginIdRef, readReservationTx, reservationDoc, reservationFreeFor } from "./loginIds";
import { listEmails } from "./profile";

const ms = (t: Timestamp | null | undefined) => (t ? t.toMillis() : null);

export function accountSummary(u: UserDoc) {
  return {
    accountId: u.accountId,
    accountType: u.accountType,
    scopeCode: u.scopeCode,
    label: u.label,
    status: u.status,
    holderRound: u.holderRound,
    holderName: u.holderName,
    holderPhone: u.holderPhone,
    openAssignments: u.openAssignments ?? 0,
    resettingFor: u.resettingFor ?? null,
    hasLogin: !!u.authUid,
    lastLoginAt: ms(u.lastLoginAt as Timestamp | null | undefined),
    loginId: u.loginId ?? null,
    loginIdVersion: u.loginIdVersion ?? 0,
    loginIdTemporary: isTemporaryLoginId(u),
    loginAlias: u.loginAlias ? { email: u.loginAlias.email, setAt: ms(u.loginAlias.setAt as Timestamp | null | undefined) } : null,
    handover: u.mailboxHandover
      ? {
          valid: handoverValid(u),
          kind: u.mailboxHandover.kind,
          loginId: u.mailboxHandover.loginId,
          holderRound: u.mailboxHandover.holderRound,
          loginIdVersion: u.mailboxHandover.loginIdVersion,
          confirmedBy: u.mailboxHandover.confirmedBy?.accountId ?? null,
          confirmedAt: ms(u.mailboxHandover.confirmedAt as Timestamp | null | undefined),
        }
      : null,
  };
}

export const adminBulkCreateAccountsDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  const s = await requireStaff(req, { types: ["admin"] });
  return ensureAccounts(await specsFromFirestore(), s);
});

const EXTRA_ID_RE = /^(finance|admin)(-[0-9]{1,3})?$/;

/** 재정부·관리자 계정 추가 (9.1): starts unregistered; registration is approved by an admin. */
export const adminCreateAccountDef = defineCallable(
  { schema: z.object({ accountType: z.enum(["finance", "admin"]), accountId: z.string().max(40) }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
    const id = requireAccountId(data.accountId);
    const m = EXTRA_ID_RE.exec(id);
    if (!m || m[1] !== data.accountType) invalid("invalid_account_id", "아이디는 finance-2, admin-2 같은 형식이어야 합니다.");
    await db.runTransaction(async (tx) => {
      await recheckStaffInTx(tx, s);
      const snap = await tx.get(userRef(id));
      const loginId = defaultLoginId(id);
      const res = await readReservationTx(tx, loginId);
      if (snap.exists) precondition("account_exists", "이미 있는 아이디입니다.");
      if (!reservationFreeFor(res, id)) precondition("login_id_taken", "기본 로그인 아이디를 다른 계정이 쓰고 있습니다.");
      tx.create(userRef(id), newAccountDoc({ accountId: id, accountType: data.accountType, scopeCode: null, label: labelFor(data.accountType, id) }, s.accountId));
      tx.set(loginIdRef(loginId), reservationDoc(id, loginId));
      writeAudit(tx, { action: "account.create", actor: { accountId: s.accountId, authUid: s.uid }, target: `users/${id}`, details: { accountType: data.accountType } });
    });
    return { accountId: id };
  },
);

export const adminListAccountsDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  await requireStaff(req, { types: ["admin"] });
  const snap = await db.collection("users").get();
  const users = snap.docs.map((d) => d.data() as UserDoc);
  const counts = await Promise.all(
    users.map((u) => notifyEmailsCol(u.accountId).where("status", "==", "verified").count().get().then((c) => c.data().count)),
  );
  // 9.14.2: whether the linked login still has to change an admin-set password (and until when).
  const linked = users.filter((u) => !!u.authUid);
  const logins = linked.length ? await db.getAll(...linked.map((u) => db.doc(`authAccounts/${u.authUid}`))) : [];
  const loginOf = new Map(logins.map((l) => [l.id, l.data() as AuthAccount | undefined]));
  const order = { admin: 0, finance: 1, chair: 2, dept: 3 } as const;
  const accounts = users.map((u, i) => {
    const l = u.authUid ? loginOf.get(u.authUid) : undefined;
    const gate = l && l.status === "active" ? loginGate(l) : "ok";
    return {
      ...accountSummary(u),
      // 9.10.2 D6: the linked login uid the screen sends as expectAuthUid (admins see every account).
      authUid: u.authUid ?? null,
      verifiedEmails: counts[i],
      passwordGate: gate,
      adminSetPassword: l?.origin === "admin_set" && l.status === "active",
      mustChangeUntil: ms(l?.mustChangeUntil as Timestamp | null | undefined),
    };
  });
  accounts.sort((a, b) => order[a.accountType] - order[b.accountType] || (a.scopeCode ?? "").localeCompare(b.scopeCode ?? "", "en", { numeric: true }) || a.accountId.localeCompare(b.accountId));
  return { accounts };
});

export const adminGetAccountDef = defineCallable({ schema: z.object({ accountId: z.string().max(100) }) }, async (data, req) => {
  await requireStaff(req, { types: ["admin"] });
  const id = requireAccountId(data.accountId);
  const snap = await userRef(id).get();
  if (!snap.exists) notFound("account_not_found");
  const u = snap.data() as UserDoc;
  const [holders, emails, requests, redirectOf] = await Promise.all([
    db.collection(`users/${id}/holders`).get(),
    listEmails(id),
    db.collection("registrationRequests").where("accountId", "==", id).get(),
    db.collection("departments").where("redirect.toId", "==", id).get(),
  ]);
  return {
    account: { ...accountSummary(u), authUid: u.authUid ?? null }, // authUid: 9.10.2 D6 expectAuthUid
    holders: holders.docs
      .map((h) => ({
        round: Number(h.get("round") ?? h.id),
        holderName: h.get("holderName") ?? null,
        approvedBy: h.get("approvedBy") ?? null,
        method: h.get("method") ?? null,
        appliedAt: ms(h.get("appliedAt")),
        approvedAt: ms(h.get("approvedAt")),
        activatedAt: ms(h.get("activatedAt")),
        endedAt: ms(h.get("endedAt")),
      }))
      .sort((a, b) => b.round - a.round),
    emails,
    requests: requests.docs
      .map((r) => {
        const x = r.data() as RegistrationRequestDoc;
        return { requestId: r.id, kind: x.kind, source: x.source, status: x.status, createdAt: ms(x.createdAt), applicantName: x.applicant?.name ?? null };
      })
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
      .slice(0, 20),
    redirectTargetOf: redirectOf.docs.map((d) => ({ code: d.id, name: d.get("name") })),
  };
});

// 9.3 등록 권한 재발급 (adminReissueRegistration) was removed by 9.14.4: a reset account starts the new registration.

/** /admin/audit: auditLogs list for admins and finance (10.2). */
export const listAuditLogsDef = defineCallable(
  {
    schema: z.object({
      limit: z.number().int().min(1).max(200).optional(),
      beforeMs: z.number().int().optional(),
      target: z.string().max(200).optional(),
    }),
  },
  async (data, req) => {
    await requireStaff(req, { types: ["admin", "finance"] });
    let q: FirebaseFirestore.Query = db.collection("auditLogs");
    if (data.target) q = q.where("target", "==", data.target);
    q = q.orderBy("at", "desc");
    if (data.beforeMs) q = q.startAfter(Ts.fromMillis(data.beforeMs));
    const snap = await q.limit(data.limit ?? 50).get();
    return {
      logs: snap.docs.map((d) => {
        const x = d.data();
        return { id: d.id, action: x.action, actor: x.actor, target: x.target ?? null, reason: x.reason ?? null, details: x.details ?? null, at: ms(x.at) };
      }),
    };
  },
);
