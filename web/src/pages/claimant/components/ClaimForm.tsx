// The editable part of the claim form (design.md 8.1 steps 2–6), shared by the new-claim and revision screens.
import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { LIMITS } from "@shared/constants";
import { formatCents } from "@shared/money";
import { call } from "../../../lib/api";
import type { PubCommittee } from "../lib/codes";
import { formProblems, newKey, newReceipt, totalCents, type UiFile, type UiForm, type UiReceipt } from "../lib/formModel";
import { releaseSlot, uploadReceiptFile } from "../lib/upload";
import { PrepareError } from "../lib/images";
import { errorText } from "../../../lib/errors";
import { ApiError } from "../../../lib/api";
import { ReceiptCard, type ConflictKind } from "./ReceiptCard";
import { ClaimantSection } from "./ClaimantSection";

interface Props {
  draftId: string;
  codes: PubCommittee[];
  form: UiForm;
  setForm: Dispatch<SetStateAction<UiForm>>;
  serverConflicts: Record<string, ConflictKind[]>;
  serverUnavailableItems?: Set<string>;
  email: string;
  publicDevice: boolean;
  rememberInfo: boolean;
  onRememberInfo: (v: boolean) => void;
  onOpenFile: (f: UiFile) => void;
  /** Revision screen: existing files kept in the round changed (server budget, 6.6). */
  onKeptFilesChanged?: (keptFileIds: string[]) => void;
  onNext: () => void;
  nextLabel: string;
}

export function ClaimForm(p: Props) {
  const { form, setForm } = p;
  const [showErrors, setShowErrors] = useState(false);
  const [draftConflicts, setDraftConflicts] = useState<Record<string, ConflictKind[]>>({});
  const committee = p.codes.find((c) => c.code === form.committeeCode);
  const dept = committee?.departments.find((d) => d.code === form.departmentCode);
  const items = dept?.items ?? [];
  const unavailable = useMemo(() => {
    const s = new Set(p.serverUnavailableItems ?? []);
    const valid = new Set(items.map((i) => i.code));
    form.receipts.forEach((r) => r.allocations.forEach((a) => a.itemCode && !valid.has(a.itemCode) && s.add(a.itemCode)));
    return s;
  }, [items, form.receipts, p.serverUnavailableItems]);

  const updateReceipt = (rid: string, fn: (r: UiReceipt) => UiReceipt) =>
    setForm((f) => ({ ...f, receipts: f.receipts.map((r) => (r.receiptId === rid ? fn(r) : r)) }));
  const updateFile = (key: string, patch: Partial<UiFile>) =>
    setForm((f) => ({ ...f, receipts: f.receipts.map((r) => ({ ...r, files: r.files.map((x) => (x.key === key ? { ...x, ...patch } : x)) })) }));

  const keptIds = (f: UiForm) => f.receipts.flatMap((r) => r.files.filter((x) => x.kind === "existing").map((x) => x.fileId!));

  function addFiles(rid: string, files: File[]) {
    for (const file of files) {
      const key = newKey("f");
      updateReceipt(rid, (r) => ({ ...r, files: [...r.files, { key, kind: "new", contentType: file.type, sizeBytes: file.size, status: "uploading" }] }));
      uploadReceiptFile(p.draftId, file)
        .then((u) => updateFile(key, { status: "done", slotId: u.slotId, contentType: u.contentType, sizeBytes: u.sizeBytes, sha256: u.sha256, previewUrl: u.previewUrl }))
        .catch((e) => {
          const reason = e instanceof PrepareError ? e.reason : e instanceof ApiError ? e.reason : "upload_failed";
          updateFile(key, { status: "error", error: reason === "upload_failed" ? "올리지 못했습니다. 다시 시도해 주세요." : errorText(reason) });
        });
    }
  }

  function removeFile(rid: string, file: UiFile) {
    if (file.kind === "new" && file.slotId) void releaseSlot(p.draftId, file.slotId);
    if (file.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(file.previewUrl);
    setForm((f) => {
      const next = { ...f, receipts: f.receipts.map((r) => (r.receiptId === rid ? { ...r, files: r.files.filter((x) => x.key !== file.key) } : r)) };
      if (file.kind === "existing") p.onKeptFilesChanged?.(keptIds(next));
      return next;
    });
  }

  function removeReceipt(r: UiReceipt) {
    r.files.forEach((f) => f.kind === "new" && f.slotId && void releaseSlot(p.draftId, f.slotId));
    setForm((f) => {
      const next = { ...f, receipts: f.receipts.filter((x) => x.receiptId !== r.receiptId) };
      if (r.files.some((x) => x.kind === "existing")) p.onKeptFilesChanged?.(keptIds(next));
      return next;
    });
  }

  function move(i: number, dir: -1 | 1) {
    setForm((f) => {
      const rs = [...f.receipts];
      const j = i + dir;
      if (j < 0 || j >= rs.length) return f;
      [rs[i], rs[j]] = [rs[j], rs[i]];
      return { ...f, receipts: rs };
    });
  }

  // 작성 중에는 이 청구서 안의 카드끼리 같은 파일·같은 정보가 있는지 바로 알려 준다 (checkDraftDuplicates).
  const dupInput = JSON.stringify(
    form.receipts.map((r) => ({
      receiptId: r.receiptId,
      receiptDate: r.receiptDate,
      merchant: r.noMerchant ? null : r.merchant,
      noMerchant: r.noMerchant,
      receiptAmount: r.receiptAmount,
      fileHashes: r.files.filter((f) => f.sha256).map((f) => f.sha256!),
      // 예외 사유가 있으면 서버가 제출 때와 같은 규칙으로 판단한다 (duplicates/inClaim).
      exceptionReason: r.exceptionReason,
    })),
  );
  useEffect(() => {
    const receipts = JSON.parse(dupInput) as { receiptDate: string; receiptAmount: string; fileHashes: string[] }[];
    if (receipts.length < 2) {
      setDraftConflicts({});
      return;
    }
    const t = setTimeout(() => {
      call<{ conflicts: { receiptId: string; kind: ConflictKind }[] }>("checkDraftDuplicates", { draftId: p.draftId, receipts })
        .then((r) => {
          const m: Record<string, ConflictKind[]> = {};
          r.conflicts.forEach((c) => (m[c.receiptId] = [...(m[c.receiptId] ?? []), c.kind]));
          setDraftConflicts(m);
        })
        .catch(() => undefined);
    }, 800);
    return () => clearTimeout(t);
  }, [dupInput, p.draftId]);

  const problems = formProblems(form);
  const total = totalCents(form);
  const conflictsFor = (rid: string) => [...new Set([...(p.serverConflicts[rid] ?? []), ...(draftConflicts[rid] ?? [])])];

  return (
    <div className="stack has-action-bar">
      <section className="card stack" aria-label="분류">
        <h2 style={{ margin: 0 }}>분류</h2>
        <div className="field">
          <label htmlFor="cl-committee">위원회</label>
          <select id="cl-committee" value={form.committeeCode} onChange={(e) => setForm((f) => ({ ...f, committeeCode: e.target.value, departmentCode: "" }))}>
            <option value="">위원회를 고르세요</option>
            {p.codes.map((c) => (
              <option key={c.code} value={c.code}>{c.name}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="cl-dept">부서</label>
          <select id="cl-dept" value={form.departmentCode} disabled={!committee} onChange={(e) => setForm((f) => ({ ...f, departmentCode: e.target.value }))}>
            <option value="">{committee ? "부서를 고르세요" : "먼저 위원회를 고르세요"}</option>
            {committee?.departments.map((d) => (
              <option key={d.code} value={d.code}>{d.name}</option>
            ))}
          </select>
        </div>
      </section>

      {form.receipts.map((r, i) => (
        <ReceiptCard
          key={r.receiptId}
          index={i}
          count={form.receipts.length}
          receipt={r}
          items={items}
          conflicts={conflictsFor(r.receiptId)}
          unavailableItems={unavailable}
          showErrors={showErrors}
          onChange={(nr) => updateReceipt(r.receiptId, () => nr)}
          onRemove={() => removeReceipt(r)}
          onMove={(d) => move(i, d)}
          onAddFiles={(fs) => addFiles(r.receiptId, fs)}
          onRemoveFile={(f) => removeFile(r.receiptId, f)}
          onOpenFile={p.onOpenFile}
        />
      ))}
      {form.receipts.length < LIMITS.receiptsPerClaim && (
        <button className="btn big" onClick={() => setForm((f) => ({ ...f, receipts: [...f.receipts, newReceipt()] }))}>
          + 영수증 추가
        </button>
      )}

      <ClaimantSection
        form={form}
        onChange={(f) => setForm(f)}
        email={p.email}
        publicDevice={p.publicDevice}
        rememberInfo={p.rememberInfo}
        onRememberInfo={p.onRememberInfo}
      />

      {showErrors && problems.length > 0 && (
        <div className="card">
          {problems.map((t) => (
            <p key={t} className="error" style={{ margin: "0.2rem 0" }}>{t}</p>
          ))}
        </div>
      )}

      <div className="action-bar claim-total-bar">
        <div className="claim-total">
          영수증 {form.receipts.length}개 · 청구 합계 <strong>{formatCents(total)}</strong>
        </div>
        <button
          className="btn primary"
          onClick={() => {
            setShowErrors(true);
            if (!problems.length && !unavailable.size) p.onNext();
            else window.scrollTo({ top: 0, behavior: "smooth" });
          }}
        >
          {p.nextLabel}
        </button>
      </div>
    </div>
  );
}
