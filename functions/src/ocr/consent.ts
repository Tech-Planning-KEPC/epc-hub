// setOcrConsent (design.md 6.9.1 서버의 켜기 기록과 동의 세대, 11장).
//   - on : accepted only with the current notice version and when the screen's expectedGen equals the server's
//          consentGen (a late "on" can never overwrite an "off" already applied). Entry limit applies.
//   - off: always accepted (any notice version, any gen, no entry limit) and bumps the gen even when already off.
//   - every accepted request bumps consentGen by one; it never goes down.
//   - the same requestId again writes nothing and returns the current state.
// App Check is always enforced (wrapper extra option), no secrets.
import { z } from "zod";
import { db, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { clientIp, requireAnonymous } from "../lib/session";
import { precondition } from "../lib/errors";
import { checkDraft, draftIdSchema, draftRef, loadDraftInTx } from "../claimant/drafts";
import { OCR_NOTICE_VERSION } from "./constants";
import { consentRef, type OcrConsentDoc } from "./model";
import { hitEntryLimit } from "./quota";
import { guarded } from "./log";

export const ocrRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

const schema = z.object({
  draftId: draftIdSchema,
  on: z.boolean(),
  noticeVersion: z.string().max(60),
  expectedGen: z.number().int().min(0).max(1_000_000),
  requestId: ocrRequestIdSchema,
});

export interface ConsentResult {
  accepted: boolean;
  /** Why an "on" was refused. */
  reason: "notice_outdated" | "gen_mismatch" | "limited" | null;
  on: boolean;
  consentGen: number;
  noticeVersion: string;
}

const view = (c: OcrConsentDoc | undefined, accepted: boolean, reason: ConsentResult["reason"]): ConsentResult => ({
  accepted,
  reason,
  on: !!c?.on,
  consentGen: c?.consentGen ?? 0,
  noticeVersion: OCR_NOTICE_VERSION,
});

export async function setConsent(uid: string, ip: string, data: z.infer<typeof schema>, nowMs = Date.now()): Promise<ConsentResult> {
  if (data.on && !(await hitEntryLimit("consent", uid, ip, nowMs))) {
    // Ownership first: a limited caller must not learn another draft's consent state.
    checkDraft(await draftRef(data.draftId).get(), uid, ["new", "revision"]);
    const cur = (await consentRef(data.draftId).get()).data();
    return view(cur, false, "limited");
  }
  return db.runTransaction(async (tx) => {
    const d = await loadDraftInTx(tx, uid, data.draftId, ["new", "revision"]);
    if (d.status !== "open") precondition("draft_submitted");
    const cur = (await tx.get(consentRef(data.draftId))).data();
    if (cur && cur.lastRequestId === data.requestId) return view(cur, true, null);
    const gen = cur?.consentGen ?? 0;
    if (data.on) {
      if (data.noticeVersion !== OCR_NOTICE_VERSION) return view(cur, false, "notice_outdated");
      if (data.expectedGen !== gen) return view(cur, false, "gen_mismatch");
    }
    const next: OcrConsentDoc = {
      on: data.on,
      noticeVersion: data.on ? OCR_NOTICE_VERSION : cur?.noticeVersion ?? null,
      consentGen: gen + 1,
      lastRequestId: data.requestId,
      at: Timestamp.fromMillis(nowMs),
    };
    tx.set(consentRef(data.draftId), next);
    return view(next, true, null);
  });
}

export const setOcrConsentDef = defineCallable(
  { schema, options: { enforceAppCheck: true, secrets: [] } },
  async (data, req) => {
    const { uid } = requireAnonymous(req);
    return guarded(() => setConsent(uid, clientIp(req), data));
  },
);
