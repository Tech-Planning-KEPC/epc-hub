// 9.14.9 초기화 요청 (release requests): an applicant whose verified personal email is already registered on another
// account asks that account's approver to free it. The request itself changes nothing; the approver confirms with the
// CURRENT holder through a contact the church already knows, records how, and then resets the account (9.14.3), rejects
// that account's pending registration, closes with guidance (the address is that account's primary login id), or
// refuses. The requester only gets a short public result mail.
//
// releaseRequests/{id} = {
//   targetAccountId, accountId (the account the applicant is registering for), targetLabel, forLabel,
//   reservation: { keyHash, kind, state, reservationId, email }, email (the verified address; removed on close),
//   emailKey, applicant: { name, memberNo, phone }, status: open | released | rejected | closed | expired,
//   outcome, approverType, approverAccountId, committeeCode, escalatedAt, decision, createdAt, expiresAt, updatedAt }
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { normalizeUsPhone } from "../shared/phone";
import type { Actor } from "../shared/types";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { denied, invalid, notFound, precondition } from "../lib/errors";
import { verifyToken } from "../lib/links";
import { hitLimits } from "../lib/rateLimit";
import { actorOf, clientIp, recheckStaffInTx, requireAnonymous, requireStaff, type StaffSession } from "../lib/session";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { isValidReason } from "../shared/claimRules";
import { getUserTx, regEmailCheckRef, userRef, type RegistrationRequestDoc, type UserDoc } from "./model";
import { assertCanDecideTx, canDecideSync, resolveApproverTx } from "./approvers";
import { lookupAddressTx, type AddressOwner } from "./addressReservations";
import { prepareCloseRegistrationTx, rejectRegistrationWrites, REAUTH_SECONDS, type RegEmailCheckDoc } from "./registration";
import { resetAccountsCore } from "./reset";

export const RELEASE_REQUEST_DAYS = 14;
export const RELEASE_DEFAULT_REASON = "개인 이메일 이전 요청";
const DAY_MS = 86400_000;

export const releaseRequestRef = (id: string) => db.doc(`releaseRequests/${id}`);

export type ReleaseStatus = "open" | "released" | "rejected" | "closed" | "expired";

export interface ReleaseRequestDoc {
  targetAccountId: string;
  accountId: string;
  /** registration: a new applicant (code proof); alias_change: an active holder changing their login alias. */
  source?: "registration" | "alias_change";
  targetLabel: string;
  targetAccountType: string;
  forLabel: string;
  reservation: { keyHash: string; kind: "primary" | "alias"; state: "active" | "pending"; reservationId: string | null; requestId: string | null };
  email: string | null;
  emailKey: string;
  applicant: { name: string; memberNo: string; phone: string } | null;
  status: ReleaseStatus;
  outcome: "reset" | "registration_rejected" | "primary_guidance" | "refused" | "expired" | null;
  approverType: "chair" | "admin";
  approverAccountId: string | null;
  committeeCode: string | null;
  escalatedAt: Timestamp | null;
  decision: { by: Actor; method: string | null; note: string | null; reason: string | null; at: Timestamp } | null;
  createdAt: Timestamp;
  expiresAt: Timestamp;
  updatedAt: Timestamp;
}

/** The approver helpers take a registration-request shape; a release request carries the same routing fields. */
const asRouting = (r: ReleaseRequestDoc) => r as unknown as RegistrationRequestDoc;

const sameOwner = (o: AddressOwner | null | undefined, r: ReleaseRequestDoc["reservation"], targetAccountId: string) =>
  !!o && o.accountId === targetAccountId && o.kind === r.kind && (o.reservationId ?? null) === (r.reservationId ?? null);

// ---------- requestAccountRelease (anonymous, code proof) ----------

type ReleaseSource =
  | { kind: "registration"; checkId: string; anonUid: string; name: string; memberNo: string; phone: string }
  | { kind: "alias_change"; accountId: string; holderRound: number; email: string; conflictAccountId: string };

export const requestAccountReleaseDef = defineCallable(
  {
    schema: z.object({
      /** Registration path (anonymous session): the verified registration code proof + the applicant's details. */
      checkId: z.string().regex(/^[A-Za-z0-9]{20}$/).optional(),
      name: z.string().trim().min(1).max(40).optional(),
      memberNo: z.string().trim().regex(/^\d{1,10}$/).optional(),
      phone: z.string().max(40).optional(),
      /** 내 정보 alias change path (9.14.9 마지막 문단): signed proof from verifyLoginAliasChange (purpose alias_release). */
      aliasChangeProof: z.string().max(4096).optional(),
    }),
  },
  async (data, req) => {
    let src: ReleaseSource;
    let limitEmail: string | null;
    if (data.aliasChangeProof) {
      const p = verifyToken<{ p: string; exp: number; a: string; r: number; e: string; c: string }>(data.aliasChangeProof, "alias_release");
      if (!p || typeof p.a !== "string" || typeof p.e !== "string" || typeof p.c !== "string") denied("proof_invalid", "확인이 끝났거나 시간이 지났습니다. 주소를 다시 확인해 주세요.");
      src = { kind: "alias_change", accountId: p.a, holderRound: Number(p.r), email: p.e, conflictAccountId: p.c };
      limitEmail = p.e;
    } else {
      const anon = requireAnonymous(req);
      if (!data.checkId || !data.name || !data.memberNo || !data.phone) invalid("invalid_input", "이름, 교인번호, 개인 전화를 적어 주세요.");
      const phone = normalizeUsPhone(data.phone);
      if (!phone) invalid("invalid_phone", "미국 전화번호 형식이 아닙니다.");
      src = { kind: "registration", checkId: data.checkId, anonUid: anon.uid, name: data.name, memberNo: data.memberNo, phone };
      const pre = (await regEmailCheckRef(data.checkId).get()).data() as RegEmailCheckDoc | undefined;
      limitEmail = pre?.email ?? null;
      if (!pre) {
        await hitLimits([{ key: `relReq:ip:${clientIp(req)}`, max: 10, windowSeconds: 86400 }]);
        precondition("check_invalid", "확인 요청이 바뀌었거나 끝났습니다. 코드를 다시 받아 주세요.");
      }
    }
    await hitLimits([
      { key: `relReq:ip:${clientIp(req)}`, max: 10, windowSeconds: 86400 },
      ...(limitEmail ? [{ key: `relReq:addr:${limitEmail}`, max: 3, windowSeconds: 86400 }] : []),
    ]);
    const id = db.collection("releaseRequests").doc().id;
    const status = await db.runTransaction(async (tx) => {
      // ---- reads: who asks, for which address, which owner they saw ----
      let forUser: UserDoc;
      let email: string;
      let sawOwner: { accountId: string; kind?: "primary" | "alias" };
      let applicant: ReleaseRequestDoc["applicant"];
      let checkRef: ReturnType<typeof regEmailCheckRef> | null = null;
      if (src.kind === "registration") {
        checkRef = regEmailCheckRef(src.checkId);
        const c = (await tx.get(checkRef)).data() as RegEmailCheckDoc | undefined;
        const u = c ? await getUserTx(tx, c.accountId) : null;
        if (!c || !u || c.anonUid !== src.anonUid || c.status !== "verified" || !c.conflict) precondition("check_invalid", "확인 요청이 바뀌었거나 끝났습니다. 코드를 다시 받아 주세요.");
        if (c.holderRound !== u.holderRound || c.loginIdVersion !== (u.loginIdVersion ?? 0) || c.requestNo !== (u.registrationRequestNo ?? 0)) {
          precondition("check_invalid", "확인 요청이 바뀌었거나 끝났습니다. 코드를 다시 받아 주세요.");
        }
        forUser = u;
        email = c.email;
        sawOwner = { accountId: c.conflict.accountId, kind: c.conflict.kind };
        applicant = { name: src.name, memberNo: src.memberNo, phone: src.phone };
      } else {
        const u = await getUserTx(tx, src.accountId);
        // The requester must still be the same active holder (9.14.9 내 정보 주소 변경).
        if (!u || u.status !== "active" || u.holderRound !== src.holderRound) denied("proof_invalid", "확인이 끝났거나 시간이 지났습니다. 주소를 다시 확인해 주세요.");
        forUser = u;
        email = src.email;
        sawOwner = { accountId: src.conflictAccountId };
        applicant = { name: u.holderName ?? "", memberNo: u.holderMemberNo ?? "", phone: u.holderPhone ?? "" };
      }
      const l = (await lookupAddressTx(tx, email))!;
      const o = l.owner;
      if (!o || o.accountId === forUser.accountId) return "no_conflict" as const;
      if (o.accountId !== sawOwner.accountId || (sawOwner.kind && o.kind !== sawOwner.kind)) precondition("conflict_changed", "주소의 등록 상태가 바뀌었습니다. 다시 확인해 주세요.");
      // One open request per conflicting account (9.14.9 한도).
      const open = await tx.get(db.collection("releaseRequests").where("targetAccountId", "==", o.accountId).where("status", "==", "open").limit(1));
      if (!open.empty) return "already_requested" as const;
      const approver = await resolveApproverTx(tx, o.user);
      // ---- writes ----
      const now = Date.now();
      const doc: Omit<ReleaseRequestDoc, "createdAt" | "updatedAt"> = {
        targetAccountId: o.accountId,
        accountId: forUser.accountId,
        source: src.kind,
        targetLabel: o.user.label,
        targetAccountType: o.user.accountType,
        forLabel: forUser.label,
        reservation: { keyHash: l.key, kind: o.kind, state: o.state, reservationId: o.reservationId, requestId: o.requestId },
        email,
        emailKey: l.key,
        applicant,
        status: "open",
        outcome: null,
        approverType: approver.approverType,
        approverAccountId: approver.approverAccountId,
        committeeCode: approver.committeeCode,
        escalatedAt: null,
        decision: null,
        expiresAt: Timestamp.fromMillis(now + RELEASE_REQUEST_DAYS * DAY_MS),
      };
      tx.create(releaseRequestRef(id), { ...doc, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      if (checkRef) tx.update(checkRef, { status: "used", releaseRequestId: id, usedAt: FieldValue.serverTimestamp() });
      enqueueMail(tx, {
        type: "release_request",
        to: [approver.recipient],
        data: { targetAccountId: o.accountId, targetLabel: o.user.label, forLabel: forUser.label },
      });
      writeAudit(tx, {
        action: "release_request.create",
        actor: "claimant",
        target: `users/${o.accountId}`,
        details: { releaseRequestId: id, forAccountId: forUser.accountId, source: src.kind, emailKey: l.key, kind: o.kind, state: o.state },
      });
      return "requested" as const;
    });
    return { status };
  },
);

// ---------- decideReleaseRequest (approver) ----------

export const RELEASE_CHECK_METHODS = ["church_phone", "in_person", "other"] as const;

const decideSchema = z.object({
  requestId: z.string().min(1).max(64),
  decision: z.enum(["reset", "reject_registration", "close_primary", "reject"]),
  /** How the CURRENT holder of the conflicting account was reached (a contact the church already knows). */
  method: z.enum(RELEASE_CHECK_METHODS).optional(),
  methodNote: z.string().trim().max(100).optional(),
  reason: z.string().max(200).optional(),
});

type Decision = z.infer<typeof decideSchema>;

const plainActor = (s: StaffSession, me: UserDoc): Actor => ({ ...actorOf(s, me), holderName: null });

/** Close the release request (writes): status, decision, the public result mail, the address removed. */
function closeWrites(tx: Transaction, id: string, r: ReleaseRequestDoc, status: ReleaseStatus, outcome: ReleaseRequestDoc["outcome"], decision: ReleaseRequestDoc["decision"], actor: Actor | "system") {
  tx.update(releaseRequestRef(id), { status, outcome, decision, email: null, updatedAt: FieldValue.serverTimestamp() });
  // Short public wording only: no reviewer notes, no other people's data (9.14.9).
  if (r.email && outcome !== "expired") {
    const result = outcome === "reset" || outcome === "registration_rejected" ? "released" : outcome === "primary_guidance" ? "primary" : "refused";
    enqueueMail(tx, { type: "release_request_result", to: [{ kind: "address", email: r.email }], data: { result } });
  }
  writeAudit(tx, {
    action: `release_request.${status}`,
    actor: actor === "system" ? "system" : { accountId: actor.accountId, authUid: actor.authUid },
    target: `users/${r.targetAccountId}`,
    reason: decision?.reason ?? null,
    details: { releaseRequestId: id, outcome, method: decision?.method ?? null, emailKey: r.emailKey },
  });
}

function requireMethod(d: Decision): { method: string; note: string | null } {
  if (!d.method) invalid("method_required", "지금 담당자에게 확인한 방법을 골라 주세요.");
  const note = d.methodNote?.trim() || null;
  if (d.method === "other" && !(note && note.length >= 2)) invalid("method_note_required", "확인한 방법을 적어 주세요.");
  return { method: d.method, note };
}

export const decideReleaseRequestDef = defineCallable({ schema: decideSchema }, async (data, req) => {
  const s = await requireStaff(req, { types: ["chair", "admin"], recentAuthSeconds: REAUTH_SECONDS });
  const reason = (data.reason ?? "").trim();
  const needsMethod = data.decision === "reset" || data.decision === "reject_registration";
  const m = needsMethod ? requireMethod(data) : { method: null, note: data.methodNote?.trim() || null };
  if (data.decision === "reject" && !isValidReason(reason)) invalid("reason_required", "사유를 5자 이상 적어 주세요.");
  if (data.decision === "reset" && !isValidReason(reason || RELEASE_DEFAULT_REASON)) invalid("reason_required", "사유를 5자 이상 적어 주세요.");

  // Transaction 1: re-check the reservation, the request and the approver; non-reset decisions commit here.
  const first = await db.runTransaction(async (tx) => {
    const r = (await tx.get(releaseRequestRef(data.requestId))).data() as ReleaseRequestDoc | undefined;
    if (!r) notFound("request_not_found");
    const me = (await recheckStaffInTx(tx, s)) as UserDoc;
    await assertCanDecideTx(tx, s, asRouting(r));
    if (r.status !== "open" || r.expiresAt.toMillis() <= Date.now()) precondition("request_not_open", "이미 처리되었거나 닫힌 요청입니다.");
    const l = r.email ? await lookupAddressTx(tx, r.email) : null;
    const o = l?.owner ?? null;
    const same = sameOwner(o, r.reservation, r.targetAccountId);
    const by = plainActor(s, me);
    const decision = { by, method: m.method, note: m.note, reason: reason || null, at: Timestamp.now() };
    if (data.decision === "reject") {
      closeWrites(tx, data.requestId, r, "rejected", "refused", decision, by);
      return { done: "rejected" as const };
    }
    if (!same) precondition("reservation_changed", "그사이 주소의 등록 상태가 바뀌었습니다. 목록을 새로 고쳐 주세요.");
    if (data.decision === "close_primary") {
      if (o!.kind !== "primary") precondition("not_primary", "이 주소는 로그인 아이디가 아닙니다.");
      closeWrites(tx, data.requestId, r, "closed", "primary_guidance", decision, by);
      return { done: "closed" as const };
    }
    if (data.decision === "reject_registration") {
      if (o!.kind !== "alias" || o!.state !== "pending" || !o!.requestId) precondition("not_pending_registration", "등록 신청 중인 주소가 아닙니다.");
      const close = await prepareCloseRegistrationTx(tx, o!.requestId);
      if (!close || (close.r.status !== "pending" && close.r.status !== "approved") || !close.live) precondition("request_not_pending", "이미 처리되었거나 바뀐 신청입니다.");
      await assertCanDecideTx(tx, s, close.r);
      rejectRegistrationWrites(tx, o!.requestId, close, by, reason || RELEASE_DEFAULT_REASON, "release_request");
      closeWrites(tx, data.requestId, r, "released", "registration_rejected", decision, by);
      return { done: "released" as const };
    }
    // reset: only an ACTIVE alias of an active account is freed by a reset (9.14.9 표).
    if (o!.kind === "primary") precondition("primary_login_id", "이 주소는 그 계정의 로그인 아이디라 초기화로 풀리지 않습니다. [안내로 닫기]를 써 주세요.");
    if (o!.state !== "active" || o!.user.status !== "active") precondition("not_active_alias", "사용 중인 계정의 주소가 아닙니다.");
    return { done: null, target: r.targetAccountId };
  });
  if (first.done) return { status: first.done };

  // The reset itself (9.14.3 permissions and limits, same as [초기화]).
  const out = await resetAccountsCore(s, {
    accountIds: [first.target!],
    reason: reason || RELEASE_DEFAULT_REASON,
    requestId: `release-${data.requestId}`,
    source: "release_request",
  });
  const res = out.results[0];
  if (!res || res.outcome !== "reset") precondition(res?.reason ?? "reset_failed", "초기화하지 못했습니다.", { outcome: res?.outcome ?? null });

  // Transaction 2: close the request (the address is free now).
  await db.runTransaction(async (tx) => {
    const r = (await tx.get(releaseRequestRef(data.requestId))).data() as ReleaseRequestDoc | undefined;
    const me = (await recheckStaffInTx(tx, s)) as UserDoc;
    if (!r || r.status !== "open") return;
    const by = plainActor(s, me);
    closeWrites(tx, data.requestId, r, "released", "reset", { by, method: m.method, note: m.note, reason: reason || RELEASE_DEFAULT_REASON, at: Timestamp.now() }, by);
  });
  return { status: "released" as const, openAssignments: res.openAssignments ?? 0 };
});

// ---------- list (approval inbox) ----------

export async function listReleaseRequestsFor(s: StaffSession) {
  const base = db.collection("releaseRequests").where("status", "==", "open");
  const q = s.accountType === "chair" ? base.where("approverAccountId", "==", s.accountId) : base;
  const snap = await q.limit(200).get();
  const docs = snap.docs
    .map((d) => ({ id: d.id, r: d.data() as ReleaseRequestDoc }))
    .filter((x) => s.accountType !== "chair" || x.r.approverType === "chair");
  const ids = [...new Set(docs.flatMap((x) => [x.r.targetAccountId, ...(x.r.approverAccountId ? [x.r.approverAccountId] : [])]))];
  const users = ids.length ? await db.getAll(...ids.map((id) => userRef(id))) : [];
  const byId = new Map(users.map((u) => [u.id, u.data() as UserDoc | undefined]));
  return docs
    .map(({ id, r }) => {
      const target = byId.get(r.targetAccountId);
      const chairActive = r.approverAccountId ? byId.get(r.approverAccountId)?.status === "active" : false;
      return {
        requestId: id,
        targetAccountId: r.targetAccountId,
        targetLabel: r.targetLabel,
        targetAccountType: r.targetAccountType,
        targetStatus: target?.status ?? null,
        conflictKind: r.reservation.kind,
        conflictState: r.reservation.state,
        forAccountId: r.accountId,
        forLabel: r.forLabel,
        source: r.source ?? "registration",
        applicant: r.applicant,
        email: r.email,
        createdAt: r.createdAt?.toMillis?.() ?? null,
        expiresAt: r.expiresAt?.toMillis?.() ?? null,
        approverType: r.approverType,
        canDecide: canDecideSync(s, asRouting(r), chairActive),
      };
    })
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

export const listReleaseRequestsDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  const s = await requireStaff(req, { types: ["chair", "admin"] });
  return { requests: await listReleaseRequestsFor(s) };
});

// ---------- daily: 14-day expiry ----------

export async function expireReleaseRequests(nowMs = Date.now()): Promise<number> {
  const snap = await db.collection("releaseRequests").where("status", "==", "open").get();
  let n = 0;
  for (const d of snap.docs) {
    const r = d.data() as ReleaseRequestDoc;
    if ((r.expiresAt?.toMillis?.() ?? 0) > nowMs) continue;
    const done = await db.runTransaction(async (tx) => {
      const cur = (await tx.get(d.ref)).data() as ReleaseRequestDoc | undefined;
      if (!cur || cur.status !== "open" || cur.expiresAt.toMillis() > nowMs) return false;
      closeWrites(tx, d.id, cur, "expired", "expired", null, "system");
      return true;
    });
    if (done) n++;
  }
  return n;
}
