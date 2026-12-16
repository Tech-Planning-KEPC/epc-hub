// Callables over the credential op engine (11장): completeRegistration, completePasswordReset, changePassword,
// resumeCredentialOp, completeCredentialOp, getCredentialOpResult.
import { adminTotpOff } from "../lib/env";
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { denied, invalid, notFound } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { clientIp, requireStaff } from "../lib/session";
import { opRef, type CredentialOpDoc } from "./model";
import { completeAdminOp, credentialOpRecovery, credentialOpResult, opIdFor, operatorEvidenceHash, requireRequestId, runCredentialFlow, switchLogin, type EvidenceInput } from "./credentialOps";
import { requireAccountId } from "./model";
import { sha256Hex, verifyToken } from "../lib/links";
import { proofSchema } from "./mustChangeFlow";

const requestIdSchema = z.string().min(8).max(64);
const pwSchema = z.string().min(1).max(200);
const tokenSchema = z.string().min(10).max(4096);
/** 9.10.2 D7: hex SHA-256 of the screen's recovery secret (32 random bytes, base64url). */
const recoveryHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const recoverySecretSchema = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);

const linkLimits = (req: Parameters<typeof clientIp>[0]) => [
  { key: `credLink:ip:${clientIp(req)}`, max: 30, windowSeconds: 3600 },
];

export const completeRegistrationDef = defineCallable(
  { schema: z.object({ requestId: requestIdSchema, token: tokenSchema, newPassword: pwSchema }) },
  async (data, req) => {
    await hitLimits(linkLimits(req));
    return runCredentialFlow({ kind: "registration", token: data.token }, req, requireRequestId(data.requestId), data.newPassword);
  },
);

export const completePasswordResetDef = defineCallable(
  { schema: z.object({ requestId: requestIdSchema, token: tokenSchema, newPassword: pwSchema }) },
  async (data, req) => {
    await hitLimits(linkLimits(req));
    return runCredentialFlow({ kind: "reset", token: data.token }, req, requireRequestId(data.requestId), data.newPassword);
  },
);

/**
 * 9.6: password change by the signed-in holder (recent re-auth), as a new login account (9.11).
 * 9.14.10 A: also the ONLY call a mustChange login (admin-set password) may make to finish; in production it then
 * needs `proof` (login personal email code or transfer code).
 */
export const changePasswordDef = defineCallable(
  { schema: z.object({ requestId: requestIdSchema, newPassword: pwSchema, proof: proofSchema.optional(), recoveryHash: recoveryHashSchema.optional() }) },
  async (data, req) =>
    runCredentialFlow({ kind: "change" }, req, requireRequestId(data.requestId), data.newPassword, { proof: data.proof, recoveryHash: data.recoveryHash ?? null }),
);

const evidenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("registration"), token: tokenSchema }),
  z.object({ kind: z.literal("reset"), token: tokenSchema }),
  z.object({ kind: z.literal("change") }),
]);

/** Same requestId + same evidence: continue the op with a NEW attempt (new uid), or report it done (9.11 끊긴 경우). */
export const resumeCredentialOpDef = defineCallable(
  { schema: z.object({ requestId: requestIdSchema, evidence: evidenceSchema, newPassword: pwSchema, proof: proofSchema.optional(), recoveryHash: recoveryHashSchema.optional() }) },
  async (data, req) => {
    if (data.evidence.kind !== "change") await hitLimits(linkLimits(req));
    return runCredentialFlow(data.evidence as EvidenceInput, req, requireRequestId(data.requestId), data.newPassword, {
      proof: data.proof,
      recoveryHash: data.recoveryHash ?? null,
    });
  },
);

/**
 * 9.11 3단계 연결 전환. Admin ops: caller must be signed in as the attempt's new uid with password + TOTP.
 * Non-admin ops (normally switched inside the start call): the same link evidence again.
 */
export const completeCredentialOpDef = defineCallable(
  {
    schema: z.object({
      opId: z.string().min(16).max(64),
      attemptNo: z.number().int().min(1).max(1000),
      evidence: evidenceSchema.optional(),
    }),
  },
  async (data, req) => {
    if (!data.evidence) return completeAdminOp(req, data.opId, data.attemptNo);
    const op = (await opRef(data.opId).get()).data() as CredentialOpDoc | undefined;
    if (!op) notFound("op_not_found");
    const totpOff = adminTotpOff();
    if (op.accountType === "admin" && !totpOff) denied("totp_login_required");
    const ev = data.evidence;
    let hash: string;
    if (ev.kind === "change") {
      if (!req.auth) denied("unauthenticated");
      // 9.10.2 D7 직접 완료: the caller must be the start session's uid with a session valid by C (the switch then
      // re-judges the recorded start session itself).
      const s = await requireStaff(req, { allowMustChange: true });
      if (op.startSession && op.startSession.uid !== s.uid) denied("start_session_mismatch");
      hash = sha256Hex(`change|${req.auth.uid}`);
    } else if (ev.kind === "registration" && ev.token.startsWith("op.")) {
      if (!totpOff) denied("totp_login_required"); // operator links are admin-only (TOTP path)
      hash = await operatorEvidenceHash(ev.token);
    } else {
      const ok = verifyToken(ev.token, ev.kind === "registration" ? "register_complete" : "password_reset");
      if (!ok) denied("link_invalid");
      hash = sha256Hex(`${ev.kind}|${ev.token}`);
    }
    if (hash! !== op.evidenceHash) denied("op_conflict");
    return switchLogin(data.opId, data.attemptNo, null);
  },
);

/**
 * Only says whether the op finished; grants nothing (9.11 끊긴 경우). Two forms (one IP limit for both):
 *   { opId, opSecret }                                  -> { status, done }
 *   { opId | accountId + requestId, recoverySecret }    -> { state: "done", loginEmail } | { state: "open" | "aborted" | "unknown" }
 *                                                          (9.10.2 D7; loginEmail = the new login's Auth address)
 */
export const getCredentialOpResultDef = defineCallable(
  {
    schema: z.object({
      opId: z.string().min(16).max(64).optional(),
      opSecret: z.string().min(16).max(128).optional(),
      accountId: z.string().max(100).optional(),
      requestId: requestIdSchema.optional(),
      recoverySecret: recoverySecretSchema.optional(),
    }),
  },
  async (data, req) => {
    await hitLimits([{ key: `credResult:ip:${clientIp(req)}`, max: 60, windowSeconds: 3600 }]);
    if (data.recoverySecret) {
      let opId = data.opId;
      if (!opId) {
        if (!data.accountId || !data.requestId) invalid("invalid_input");
        opId = opIdFor("change", requireAccountId(data.accountId), requireRequestId(data.requestId));
      }
      return credentialOpRecovery(opId, data.recoverySecret);
    }
    if (!data.opId || !data.opSecret) invalid("invalid_input");
    return credentialOpResult(data.opId, data.opSecret);
  },
);
