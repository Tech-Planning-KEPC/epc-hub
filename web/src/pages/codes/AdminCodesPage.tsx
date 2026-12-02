// /admin/codes — 관리자 위원회·부서 관리 (design 4.2, 6.7, 9.9).
// Create (with its 위원장/부장 account), rename, show/hide on the claim form, deactivate -> close.
import { useState, type ReactNode } from "react";
import { StaffLayout } from "../../components/StaffLayout";
import { deactivateOrg, upsertCommittee, upsertDepartment, type OrgInput } from "./api";
import { messageOf, useCodeTree } from "./useCodeTree";
import { ACCOUNT_STATUS_TEXT, ORG_STATUS_TEXT, type CodeTree, type DeactivateResult, type ListedCommittee, type ListedDepartment } from "./types";
import "./codes.css";
import { PageTitle } from "../../ui";

type Kind = "committee" | "department";
type Notice = { ok: boolean; text: string } | null;
type Run = (fn: () => Promise<string>) => Promise<boolean>;

export default function AdminCodesPage() {
  return (
    <StaffLayout allow={["admin"]}>
      <AdminCodes />
    </StaffLayout>
  );
}

function AdminCodes() {
  const { tree, error, reload } = useCodeTree();
  const [notice, setNotice] = useState<Notice>(null);
  const [adding, setAdding] = useState(false);

  const run: Run = async (fn) => {
    setNotice(null);
    try {
      const text = await fn();
      setNotice({ ok: true, text });
      await reload();
      return true;
    } catch (e) {
      setNotice({ ok: false, text: messageOf(e) });
      return false;
    }
  };

  if (error) return <main className="page"><p className="error">{error}</p></main>;
  if (!tree) return <main className="page">불러오는 중…</main>;

  return (
    <main className="page">
      <PageTitle>위원회·부서</PageTitle>
      <p className="muted">
        위원회를 만들면 위원장 계정(<code>영어이름-chair</code>), 부서를 만들면 부장 계정(<code>영어이름</code>)이 함께 만들어집니다.
        사용 중지하면 새 청구서에서 빠지고, 끝나지 않은 청구(반려 포함)가 모두 끝난 뒤 계정이 종료됩니다.
      </p>
      {notice && <p className={notice.ok ? "ok" : "error"} role="status">{notice.text}</p>}
      <div className="row" style={{ marginBottom: "0.75rem" }}>
        <button className="btn primary" onClick={() => setAdding((v) => !v)}>새 위원회</button>
      </div>
      {adding && (
        <OrgForm
          kind="committee"
          mode="create"
          onCancel={() => setAdding(false)}
          onSubmit={async (input) => {
            const ok = await run(async () => {
              const r = await upsertCommittee(input);
              return `위원회를 만들었습니다.${r.accountId ? ` 위원장 계정: ${r.accountId}` : ""}`;
            });
            if (ok) setAdding(false);
          }}
        />
      )}
      <div className="card">
        {tree.committees.map((c) => (
          <CommitteeBlock key={c.code} c={c} tree={tree} run={run} />
        ))}
        {tree.committees.length === 0 && <p className="muted">위원회가 없습니다.</p>}
      </div>
    </main>
  );
}

function AccountInfo({ id, tree }: { id: string | null; tree: CodeTree }) {
  if (!id) return <span className="muted">계정 없음 (청구 불가)</span>;
  const a = tree.accounts?.[id];
  return (
    <span className="muted">
      계정 <code>{id}</code>
      {a ? ` · ${ACCOUNT_STATUS_TEXT[a.status] ?? a.status}${a.holderName ? ` · ${a.holderName}` : ""}` : " · 아직 만들어지지 않음"}
    </span>
  );
}

function StatusBadges({ o }: { o: ListedCommittee | ListedDepartment }) {
  return (
    <>
      {o.status !== "active" && <span className={`badge ${o.status === "closed" ? "danger" : "warn"}`}>{ORG_STATUS_TEXT[o.status]}</span>}{" "}
      {o.status === "active" && !o.claimable && <span className="badge">청구 화면에 숨김</span>}
    </>
  );
}

function CommitteeBlock({ c, tree, run }: { c: ListedCommittee; tree: CodeTree; run: Run }) {
  const [mode, setMode] = useState<"none" | "edit" | "addDept" | "deactivate">("none");
  const depts = tree.departments.filter((d) => d.committeeCode === c.code);
  return (
    <div style={{ marginBottom: "0.75rem" }}>
      <div className="org-row">
        <div className="title">
          <strong>{c.code} {c.name}</strong> <StatusBadges o={c} />
          <br />
          <AccountInfo id={c.chairId} tree={tree} />
        </div>
        <OrgActions o={c} kind="committee" setMode={setMode} run={run} extra={c.status === "active" ? <button className="btn" onClick={() => setMode("addDept")}>부서 추가</button> : null} />
      </div>
      {mode === "edit" && (
        <OrgForm kind="committee" mode="update" initial={c} onCancel={() => setMode("none")}
          onSubmit={async (input) => {
            if (await run(async () => (await upsertCommittee(input), `${c.code} 위원회를 고쳤습니다.`))) setMode("none");
          }} />
      )}
      {mode === "addDept" && (
        <OrgForm kind="department" mode="create" committeeCode={c.code} onCancel={() => setMode("none")}
          onSubmit={async (input) => {
            const ok = await run(async () => {
              const r = await upsertDepartment(input);
              return `부서를 만들었습니다.${r.accountId ? ` 부장 계정: ${r.accountId}` : ""}`;
            });
            if (ok) setMode("none");
          }} />
      )}
      {mode === "deactivate" && <DeactivateForm kind="committee" o={c} run={run} onDone={() => setMode("none")} />}
      {depts.map((d) => (
        <DepartmentRow key={d.code} d={d} tree={tree} run={run} />
      ))}
    </div>
  );
}

function DepartmentRow({ d, tree, run }: { d: ListedDepartment; tree: CodeTree; run: Run }) {
  const [mode, setMode] = useState<"none" | "edit" | "deactivate">("none");
  const itemCount = tree.items.filter((i) => i.departmentCode === d.code && i.active).length;
  return (
    <>
      <div className="org-row dept">
        <div className="title">
          {d.code} {d.name} <StatusBadges o={d} />
          <span className="muted"> · 항목 {itemCount}개</span>
          {d.redirectToDeptCode && <span className="muted"> · 승인 요청을 {d.redirectToDeptCode} 부장에게 보내는 중</span>}
          <br />
          <AccountInfo id={d.leaderId} tree={tree} />
        </div>
        <OrgActions o={d} kind="department" setMode={setMode} run={run} />
      </div>
      {mode === "edit" && (
        <OrgForm kind="department" mode="update" initial={d} onCancel={() => setMode("none")}
          onSubmit={async (input) => {
            if (await run(async () => (await upsertDepartment(input), `${d.code} 부서를 고쳤습니다.`))) setMode("none");
          }} />
      )}
      {mode === "deactivate" && <DeactivateForm kind="department" o={d} run={run} onDone={() => setMode("none")} />}
    </>
  );
}

function OrgActions({ o, kind, setMode, run, extra }: {
  o: ListedCommittee | ListedDepartment;
  kind: Kind;
  setMode: (m: "edit" | "deactivate") => void;
  run: Run;
  extra?: ReactNode;
}) {
  const upsert = kind === "committee" ? upsertCommittee : upsertDepartment;
  return (
    <span className="actions row">
      {extra}
      <button className="btn" onClick={() => setMode("edit")}>고치기</button>
      {o.status === "active" && <button className="btn danger" onClick={() => setMode("deactivate")}>사용 중지</button>}
      {o.status === "closing" && (
        <>
          <button className="btn" onClick={() => void run(async () => describeResult(o, await deactivateOrg(kind, o.code)))}>종료 다시 확인</button>
          <button className="btn" onClick={() => void run(async () => (await upsert({ mode: "update", code: o.code, reactivate: true }), `${o.code} ${o.name}을(를) 다시 켰습니다.`))}>다시 켜기</button>
        </>
      )}
    </span>
  );
}

function describeResult(o: { code: string; name: string }, r: DeactivateResult): string {
  if (r.status === "closed") return `${o.code} ${o.name}을(를) 종료했습니다.${r.accountId ? ` 계정 ${r.accountId}도 종료되었습니다.` : ""}`;
  const why: string[] = [];
  if (r.blockers.unfinishedClaims > 0) why.push(`끝나지 않은 청구 ${r.blockers.unfinishedClaims >= 50 ? "50건 이상" : `${r.blockers.unfinishedClaims}건`}`);
  if (r.blockers.openAssignments > 0) why.push(`계정에 맡겨진 결재 ${r.blockers.openAssignments}건`);
  if (r.blockers.redirectsFrom.length > 0) why.push(`이 부서로 승인 요청을 보내는 부서 ${r.blockers.redirectsFrom.join(", ")}`);
  return `${o.code} ${o.name}을(를) 사용 중지했습니다. 새 청구서에서 빠집니다. ${why.join(", ")}이(가) 남아 있어 계정은 아직 종료하지 않았습니다. 모두 끝나면 [종료 다시 확인]을 누르세요.`;
}

function DeactivateForm({ kind, o, run, onDone }: { kind: Kind; o: ListedCommittee | ListedDepartment; run: Run; onDone: () => void }) {
  const [reasonText, setReason] = useState("");
  return (
    <form className="inline-form" onSubmit={async (e) => {
      e.preventDefault();
      if (await run(async () => describeResult(o, await deactivateOrg(kind, o.code, reasonText.trim())))) onDone();
    }}>
      <p>
        <strong>{o.code} {o.name}</strong>을(를) 사용 중지합니다. 새 청구서에서 바로 빠지고, 진행 중인 청구는 끝까지 처리됩니다.
        {kind === "committee" && " 위원회 아래 부서도 새 청구서에서 함께 빠집니다."} 사용 중지한 뒤에는 이 {kind === "committee" ? "위원회" : "부서"}의 취소된 청구를 복구할 수 없습니다.
      </p>
      <div className="field">
        <label htmlFor={`reason-${o.code}`}>사유 (선택)</label>
        <input id={`reason-${o.code}`} maxLength={200} value={reasonText} onChange={(e) => setReason(e.target.value)} />
      </div>
      <div className="row">
        <button className="btn danger">사용 중지</button>
        <button type="button" className="btn" onClick={onDone}>취소</button>
      </div>
    </form>
  );
}

function OrgForm({ kind, mode, initial, committeeCode, onSubmit, onCancel }: {
  kind: Kind;
  mode: "create" | "update";
  initial?: ListedCommittee | ListedDepartment;
  committeeCode?: string;
  onSubmit: (input: OrgInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [code, setCode] = useState(initial?.code ?? (committeeCode ? `${committeeCode}.` : ""));
  const [name, setName] = useState(initial?.name ?? "");
  const [slug, setSlug] = useState(initial?.slug ?? "");
  const [claimable, setClaimable] = useState(initial?.claimable ?? true);
  const [busy, setBusy] = useState(false);
  const slugLocked = mode === "update" && !!initial?.slug;
  const label = kind === "committee" ? "위원회" : "부서";
  const accountPreview = slug ? (kind === "committee" ? `${slug}-chair` : slug) : "";
  return (
    <form className="inline-form" onSubmit={async (e) => {
      e.preventDefault();
      setBusy(true);
      const input: OrgInput = { mode, code: code.trim(), name: name.trim(), claimable };
      if (slug.trim() && !slugLocked) input.slug = slug.trim();
      await onSubmit(input);
      setBusy(false);
    }}>
      <h3 className="card-title">{mode === "create" ? `새 ${label}` : `${label} 고치기`}</h3>
      <div className="row">
        <div className="field" style={{ flex: "0 0 8rem" }}>
          <label htmlFor={`org-code-${kind}`}>번호</label>
          <input id={`org-code-${kind}`} inputMode="decimal" value={code} disabled={mode === "update"} onChange={(e) => setCode(e.target.value)} />
          <span className="hint">{kind === "committee" ? "정수 (예: 22)" : "위원회 번호.한 자리 (예: 22.1)"}</span>
        </div>
        <div className="field" style={{ flex: "1 1 12rem" }}>
          <label htmlFor={`org-name-${kind}`}>이름</label>
          <input id={`org-name-${kind}`} maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="field" style={{ flex: "1 1 12rem" }}>
          <label htmlFor={`org-slug-${kind}`}>영어 이름 (계정 아이디)</label>
          <input id={`org-slug-${kind}`} autoCapitalize="none" autoCorrect="off" value={slug} disabled={slugLocked} onChange={(e) => setSlug(e.target.value.toLowerCase())} />
          <span className="hint">
            {slugLocked ? "한 번 정하면 바꿀 수 없습니다." : "영어 소문자·숫자·'-' (예: new-life)"}
            {accountPreview && ` → 계정 ${accountPreview}`}
          </span>
        </div>
      </div>
      <label className="row" style={{ marginBottom: "0.75rem" }}>
        <input type="checkbox" checked={claimable} onChange={(e) => setClaimable(e.target.checked)} />
        청구서에서 고를 수 있음 (끄면 청구 화면에 보이지 않습니다)
      </label>
      <div className="row">
        <button className="btn primary" disabled={busy || !name.trim() || !code.trim()}>{busy ? "저장하는 중…" : "저장"}</button>
        <button type="button" className="btn" onClick={onCancel}>취소</button>
      </div>
    </form>
  );
}
