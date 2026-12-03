// getDuplicateCandidates (design 6.8 예외 요청과 재정부 확인, 8.2 재정부 전용 중복 비교 패널, 11).
// Without receiptId: overview of every receipt of the current round (own thumbnails, image / near-info
// candidates, confirmation state). With receiptId (+cursor): one page of the active members of that receipt's
// date_amount summary. The cursor is signed and bound to claim/round/receipt/finance account/version; if the
// version changed the listing restarts from page 1. The last page carries the signed snapshot that
// confirmNotDuplicate requires.
import { z } from "zod";
import { FieldPath } from "firebase-admin/firestore";
import type { Claim, ClaimFile, ReceiptEntry } from "../shared/types";
import { addDays } from "../shared/time";
import { defineCallable } from "../lib/callable";
import { recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { db } from "../lib/firebase";
import { expIn, sha256Hex, signToken, verifyToken, type TokenPayload } from "../lib/links";
import { invalid, notFound } from "../lib/errors";
import { MAX_CANDIDATES, MEMBER_PAGE_SIZE, memberIdOf, metaKeyOf, refs, thumbPathOf } from "./keys";
import type { ImageCandidate, MemberDoc, ReviewDoc, SummaryDoc } from "./model";
import { confirmationMatches } from "./approvable";
import { loadAliasIndex } from "./aliases";
import { thumbUrl } from "./thumbs";
import { txnDisplay } from "./txnJudge";

type FileDoc = ClaimFile & { thumbnailPages?: number[] };

export const CURSOR_PURPOSE = "dup_cursor";
export const SNAPSHOT_PURPOSE = "dup_snapshot";
const CURSOR_TTL_DAYS = 1 / 48; // 30 minutes
const SNAPSHOT_TTL_DAYS = 1 / 12; // 2 hours

export interface CursorPayload extends TokenPayload {
  c: string; // claim
  r: number; // round
  rid: string; // receipt
  a: string; // finance account
  k: string; // metaKey
  v: number; // summary version
  after: string; // last member id
  n: number; // pages read
  cnt: number; // members listed so far
  h: string; // chained hash of listed member ids
}

export interface SnapshotPayload extends TokenPayload {
  c: string;
  r: number;
  rid: string;
  a: string;
  k: string;
  v: number;
  fids: string[];
  fh: string[];
  cnt: number;
  h: string;
}

export interface CandidateView {
  claimId: string;
  claimNo: string;
  claimStatus: string;
  sameClaim: boolean;
  receiptId: string;
  receiptDate: string;
  merchant: string | null;
  receiptAmountCents: number;
  exception: boolean;
  thumb: string | null;
  /** image: distance + matched pages; near: reasons. */
  distance?: number;
  ownFileId?: string;
  ownPage?: number;
  reasons?: string[];
  newAfterConfirmation?: boolean;
}

const entryOf = (c: Claim, receiptId: string) => c.entries.find((e) => e.receiptId === receiptId);

/** Loads claims and their files lazily (cache per request). */
class Loader {
  private claims = new Map<string, Promise<Claim | undefined>>();
  private files = new Map<string, Promise<FileDoc | undefined>>();
  claim(id: string) {
    if (!this.claims.has(id)) this.claims.set(id, refs.claim(id).get().then((s) => s.data() as Claim | undefined));
    return this.claims.get(id)!;
  }
  file(claimId: string, fileId: string) {
    const k = `${claimId}/${fileId}`;
    if (!this.files.has(k)) this.files.set(k, refs.file(claimId, fileId).get().then((s) => s.data() as FileDoc | undefined));
    return this.files.get(k)!;
  }
}

async function view(
  L: Loader,
  ownClaimId: string,
  claimId: string,
  receiptId: string,
  thumb: { fileId: string; page: number } | null,
  extra: Partial<CandidateView> = {},
): Promise<CandidateView | null> {
  const c = await L.claim(claimId);
  if (!c || c.status === "cancelled") return null;
  const e = entryOf(c, receiptId);
  if (!e) return null;
  let path: string | null = null;
  if (thumb) path = thumbPathOf(claimId, thumb.fileId, thumb.page);
  else if (e.fileIds[0]) path = (await L.file(claimId, e.fileIds[0]))?.thumbnailPath ?? null;
  return {
    claimId,
    claimNo: c.claimNo,
    claimStatus: c.status,
    sameClaim: claimId === ownClaimId,
    receiptId,
    receiptDate: e.receiptDate,
    merchant: e.merchant,
    receiptAmountCents: e.receiptAmountCents,
    exception: !!e.duplicateException,
    thumb: await thumbUrl(path),
    ...extra,
  };
}

async function ownThumbs(L: Loader, claimId: string, e: ReceiptEntry) {
  return Promise.all(
    e.fileIds.map(async (fid) => {
      const f = await L.file(claimId, fid);
      const pages = f?.thumbnailPages ?? (f?.thumbnailPath ? [1] : []);
      return {
        fileId: fid,
        fileName: f?.fileName ?? "",
        contentType: f?.contentType ?? "",
        pages: f?.pages ?? 1,
        thumbs: await Promise.all(pages.map((p) => thumbUrl(thumbPathOf(claimId, fid, p)))),
        fingerprinted: (f?.fingerprints ?? []).filter(Boolean).length,
      };
    }),
  );
}

/** ③ 정보가 조금 다름: ±1 day, ±$1, same date+amount with a different merchant, alias merchants. */
async function nearCandidates(L: Loader, claimId: string, e: ReceiptEntry, aliases: Map<string, string>, confirmedAt: number | null) {
  const dates = [addDays(e.receiptDate, -1), e.receiptDate, addDays(e.receiptDate, 1)];
  const snap = await db
    .collectionGroup("members")
    .where("kind", "==", "meta")
    .where("status", "==", "active")
    .where("receiptDate", "in", dates)
    .where("amountCents", ">=", e.receiptAmountCents - 100)
    .where("amountCents", "<=", e.receiptAmountCents + 100)
    .limit(100)
    .get();
  const mine = e.merchantKey;
  const out: CandidateView[] = [];
  for (const d of snap.docs) {
    const m = d.data() as MemberDoc;
    if (m.claimId === claimId && m.receiptId === e.receiptId) continue;
    const exact = m.receiptDate === e.receiptDate && m.amountCents === e.receiptAmountCents;
    const theirs = m.merchantNorm === "NONE" ? null : m.merchantNorm;
    const sameMerchant = mine !== null && theirs !== null && mine === theirs;
    const noneSide = mine === null || theirs === null;
    const alias = mine !== null && theirs !== null && !sameMerchant && !!aliases.get(mine) && aliases.get(mine) === aliases.get(theirs);
    if (exact && (sameMerchant || noneSide)) continue; // ② member: listed in the member pages instead
    const reasons: string[] = [];
    if (m.receiptDate !== e.receiptDate) reasons.push("date_near");
    if (m.amountCents !== e.receiptAmountCents) reasons.push("amount_near");
    if (alias) reasons.push("alias");
    else if (sameMerchant) reasons.push("same_merchant");
    else if (noneSide) reasons.push("no_merchant");
    else if (exact) reasons.push("diff_merchant");
    else continue; // near date/amount at an unrelated store: not a candidate
    const v = await view(L, claimId, m.claimId, m.receiptId, null, {
      reasons,
      newAfterConfirmation: confirmedAt !== null && m.registeredAt.toMillis() > confirmedAt,
    });
    if (v) out.push(v);
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

async function imageCandidates(L: Loader, claimId: string, round: number, e: ReceiptEntry, review: ReviewDoc, confirmedAt: number | null) {
  const own = review.rounds?.[String(round)]?.image?.[e.receiptId] ?? [];
  const reverse = Object.values(review.reverse ?? {}).filter((c) => e.fileIds.includes(c.ownFileId));
  const seen = new Set<string>();
  const out: CandidateView[] = [];
  for (const c of [...own, ...reverse].sort((a, b) => a.distance - b.distance)) {
    const k = `${c.claimId}_${c.fileId}_${c.page}|${c.ownFileId}_${c.ownPage}`;
    if (seen.has(k) || c.claimId === claimId) continue;
    seen.add(k);
    const other = await L.claim(c.claimId);
    const entry = other?.entries.find((x) => x.fileIds.includes(c.fileId));
    if (!entry) continue; // cancelled or file left that claim's current round
    const v = await view(L, claimId, c.claimId, entry.receiptId, { fileId: c.fileId, page: c.page }, {
      distance: c.distance,
      ownFileId: c.ownFileId,
      ownPage: c.ownPage,
      newAfterConfirmation: confirmedAt !== null && (c as ImageCandidate).foundAt.toMillis() > confirmedAt,
    });
    if (v) out.push(v);
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

async function overview(claimId: string, claim: Claim) {
  const L = new Loader();
  const round = claim.round;
  const [reviewSnap, aliases] = await Promise.all([refs.review(claimId).get(), loadAliasIndex()]);
  const review = (reviewSnap.data() ?? {}) as ReviewDoc;
  const keys = [...new Set(claim.entries.map((e) => metaKeyOf(e.receiptDate, e.receiptAmountCents)))];
  const sumSnaps = keys.length ? await db.getAll(...keys.map((k) => refs.summary(k))) : [];
  const summaries = new Map(keys.map((k, i) => [k, (sumSnaps[i].data() as SummaryDoc | undefined) ?? null]));
  const ownMemberSnaps = claim.entries.length
    ? await db.getAll(...claim.entries.map((e) => refs.member(metaKeyOf(e.receiptDate, e.receiptAmountCents), memberIdOf(claimId, e.receiptId))))
    : [];

  const receipts = [];
  for (let i = 0; i < claim.entries.length; i++) {
    const e = claim.entries[i];
    const metaKey = metaKeyOf(e.receiptDate, e.receiptAmountCents);
    const s = summaries.get(metaKey);
    const ownActive = (ownMemberSnaps[i].data() as MemberDoc | undefined)?.status === "active";
    const conf = review.confirmations?.[String(round)]?.[e.receiptId];
    const hashes = await Promise.all(e.fileIds.map(async (f) => (await L.file(claimId, f))?.originalSha256 ?? ""));
    const confValid = !!conf && confirmationMatches(conf, round, e, hashes) && s?.version === conf.version;
    const confirmedAt = conf ? conf.at.toMillis() : null;
    receipts.push({
      receiptId: e.receiptId,
      index: i + 1,
      receiptDate: e.receiptDate,
      merchant: e.merchant,
      noMerchant: e.merchantKey === null,
      receiptAmountCents: e.receiptAmountCents,
      claimedCents: e.claimedCents,
      exceptionReason: e.duplicateException?.reason ?? null,
      files: await ownThumbs(L, claimId, e),
      metaKey,
      version: s?.version ?? 0,
      memberCount: Math.max(0, (s?.activeCount ?? 0) - (ownActive ? 1 : 0)),
      confirmation: conf
        ? { status: confValid ? "valid" : "stale", at: conf.at.toMillis(), byName: conf.by.holderName, byAccount: conf.by.accountId, memo: conf.memo }
        : null,
      // 1.17 ② 보조 판정 display (finance only, no values): "같은 영수증으로 보임" / "낮음"으로 통과.
      txnMatch: txnDisplay(review.txnMatch?.[String(round)]?.[e.receiptId]),
      imageCandidates: await imageCandidates(L, claimId, round, e, review, confValid ? confirmedAt : null),
      nearCandidates: await nearCandidates(L, claimId, e, aliases, confValid ? confirmedAt : null),
    });
  }
  const scan = claim.duplicateScan;
  const ack = review.scanAck?.[String(round)];
  const detail = review.scan && review.scan.round === round ? review.scan : null;
  return {
    claim: {
      claimId,
      claimNo: claim.claimNo,
      status: claim.status,
      round,
      departmentName: claim.departmentName,
      committeeName: claim.committeeName,
      totalCents: claim.totalCents,
    },
    scan: {
      status: scan && scan.round === round ? scan.status : "pending",
      at: scan?.at?.toMillis() ?? null,
      detail: detail
        ? {
            pagesTotal: detail.pagesTotal,
            pagesFingerprinted: detail.pagesFingerprinted,
            chunksRead: detail.chunksRead,
            chunksTruncated: detail.chunksTruncated,
            membersRead: detail.membersRead,
          }
        : null,
      ack: ack ? { memo: ack.memo, at: ack.at.toMillis(), byName: ack.by.holderName } : null,
    },
    receipts,
  };
}

async function memberPage(claimId: string, receiptId: string, cursor: string | undefined, s: StaffSession, restarted = false): Promise<any> {
  let cur: CursorPayload | null = null;
  if (cursor) {
    cur = verifyToken<CursorPayload>(cursor, CURSOR_PURPOSE);
    if (!cur || cur.c !== claimId || cur.rid !== receiptId || cur.a !== s.accountId) invalid("cursor_invalid", "페이지 정보가 올바르지 않습니다.");
  }
  // Consistent read of claim, summary, own member and the page (read-only transaction).
  const r = await db.runTransaction(
    async (tx) => {
      const claim = (await tx.get(refs.claim(claimId))).data() as Claim | undefined;
      if (!claim) notFound("claim_not_found");
      const e = entryOf(claim, receiptId);
      if (!e) notFound("receipt_not_in_round");
      const metaKey = metaKeyOf(e.receiptDate, e.receiptAmountCents);
      const ownId = memberIdOf(claimId, receiptId);
      const [sumSnap, ownSnap] = await Promise.all([tx.get(refs.summary(metaKey)), tx.get(refs.member(metaKey, ownId))]);
      const summary = (sumSnap.data() as SummaryDoc | undefined) ?? { activeCount: 0, version: 0, merchantCounts: {}, overflow: false };
      if (cur && (cur.v !== summary.version || cur.r !== claim.round || cur.k !== metaKey)) return { restart: true as const };
      let q = refs.members(metaKey).where("status", "==", "active").orderBy(FieldPath.documentId()).limit(MEMBER_PAGE_SIZE + 2);
      if (cur) q = q.startAfter(cur.after);
      const page = await tx.get(q);
      const fileSnaps = await Promise.all(e.fileIds.map((f) => tx.get(refs.file(claimId, f))));
      return {
        restart: false as const,
        claim,
        e,
        metaKey,
        summary,
        ownActive: (ownSnap.data() as MemberDoc | undefined)?.status === "active",
        members: page.docs.filter((d) => d.id !== ownId).map((d) => ({ id: d.id, m: d.data() as MemberDoc })),
        hashes: fileSnaps.map((f) => (f.data() as ClaimFile | undefined)?.originalSha256 ?? ""),
      };
    },
    { readOnly: true },
  );
  if (r.restart) {
    if (restarted) invalid("candidates_unstable", "후보가 계속 바뀌고 있습니다. 잠시 뒤 다시 열어 주세요.");
    const first = await memberPage(claimId, receiptId, undefined, s, true);
    return { ...first, restarted: true };
  }
  const items = r.members.slice(0, MEMBER_PAGE_SIZE);
  const hasMore = r.members.length > MEMBER_PAGE_SIZE;
  const ids = items.map((x) => x.id);
  const h = sha256Hex(`${cur?.h ?? ""}\n${ids.join("\n")}`);
  const cnt = (cur?.cnt ?? 0) + items.length;
  const n = (cur?.n ?? 0) + 1;
  const base = { c: claimId, r: r.claim.round, rid: receiptId, a: s.accountId, k: r.metaKey, v: r.summary.version };

  const L = new Loader();
  const members = (
    await Promise.all(
      items.map(({ m }) =>
        view(L, claimId, m.claimId, m.receiptId, null, { exception: m.exception }).then(
          (v) =>
            v ?? {
              // Member still active but the claim view is unavailable (e.g. mid-update): show the indexed values.
              claimId: m.claimId,
              claimNo: "",
              claimStatus: "",
              sameClaim: m.claimId === claimId,
              receiptId: m.receiptId,
              receiptDate: m.receiptDate,
              merchant: m.merchantNorm === "NONE" ? null : m.merchantNorm,
              receiptAmountCents: m.amountCents,
              exception: m.exception,
              thumb: null,
            },
        ),
      ),
    )
  ).map((v) => ({ ...v, noMerchant: v.merchant === null }));
  const expected = Math.max(0, r.summary.activeCount - (r.ownActive ? 1 : 0));
  return {
    receiptId,
    metaKey: r.metaKey,
    version: r.summary.version,
    pageNo: n,
    totalPages: Math.max(1, Math.ceil(expected / MEMBER_PAGE_SIZE)),
    memberCount: expected,
    members,
    restarted,
    nextCursor: hasMore ? signToken({ p: CURSOR_PURPOSE, exp: expIn(CURSOR_TTL_DAYS), ...base, after: ids[ids.length - 1], n, cnt, h }) : null,
    snapshot: hasMore
      ? null
      : signToken({ p: SNAPSHOT_PURPOSE, exp: expIn(SNAPSHOT_TTL_DAYS), ...base, fids: r.e.fileIds, fh: r.hashes, cnt, h }),
  };
}

export const getDuplicateCandidatesDef = defineCallable(
  {
    schema: z.object({
      claimId: z.string().min(1).max(128),
      receiptId: z.string().min(1).max(64).optional(),
      cursor: z.string().min(1).max(4096).optional(),
    }),
  },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["finance"] });
    // Sensitive read (other claims' receipts): re-check the login link right before issuing URLs (9.12).
    await db.runTransaction((tx) => recheckStaffInTx(tx, s), { readOnly: true });
    if (data.receiptId) return memberPage(data.claimId, data.receiptId, data.cursor, s);
    const claim = (await refs.claim(data.claimId).get()).data() as Claim | undefined;
    if (!claim) notFound("claim_not_found");
    return overview(data.claimId, claim);
  },
);

