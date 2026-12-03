// /finance/codes — 재정부 항목 코드 관리 (design 4.2). Committee -> department -> items.
// Phone: pick committee/department with selects. Desktop: department tree on the left, items on the right.
import { useMemo, useState } from "react";
import { StaffLayout } from "../../components/StaffLayout";
import { createItem, deleteItem, updateItem } from "./api";
import { messageOf, useCodeTree } from "./useCodeTree";
import type { ListedItem } from "./types";
import "./codes.css";
import { FilterGrid, FormGrid, InlineField, PageTitle } from "../../ui";

export default function FinanceCodesPage() {
  return (
    <StaffLayout allow={["finance"]}>
      <FinanceCodes />
    </StaffLayout>
  );
}

function FinanceCodes() {
  const { tree, error, reload } = useCodeTree();
  const [deptCode, setDeptCode] = useState<string | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const committees = tree?.committees ?? [];
  const departments = tree?.departments ?? [];
  const current = departments.find((d) => d.code === deptCode) ?? null;
  const committeeCode = current?.committeeCode ?? committees[0]?.code ?? "";

  const items = useMemo(
    () => (tree?.items ?? []).filter((i) => i.departmentCode === deptCode && (showInactive || i.active)),
    [tree, deptCode, showInactive],
  );
  const hiddenCount = (tree?.items ?? []).filter((i) => i.departmentCode === deptCode && !i.active).length;

  async function run(fn: () => Promise<string>) {
    setNotice(null);
    try {
      const text = await fn();
      setNotice({ ok: true, text });
      await reload();
    } catch (e) {
      setNotice({ ok: false, text: messageOf(e) });
    }
  }

  if (error) return <main className="page"><p className="error">{error}</p></main>;
  if (!tree) return <main className="page">불러오는 중…</main>;

  return (
    <main className="page">
      <PageTitle>항목 코드</PageTitle>
      <p className="muted">
        청구서에 고르는 항목을 관리합니다. 한 번도 쓰이지 않은 코드는 [삭제]하면 지워지고, 이미 쓰인 코드는 사용 중지만 됩니다
        (지난 청구서에는 원래 이름이 남습니다).
      </p>

      <FilterGrid className="only-phone codes-pick">
        <div className="field">
          <label htmlFor="pick-committee">위원회</label>
          <select
            id="pick-committee"
            value={committeeCode}
            onChange={(e) => setDeptCode(departments.find((d) => d.committeeCode === e.target.value)?.code ?? null)}
          >
            {committees.map((c) => (
              <option key={c.code} value={c.code}>
                {c.code} {c.name}
                {c.status !== "active" ? " (사용 중지)" : ""}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="pick-dept">부서</label>
          <select id="pick-dept" value={deptCode ?? ""} onChange={(e) => setDeptCode(e.target.value || null)}>
            <option value="">부서를 고르세요</option>
            {departments
              .filter((d) => d.committeeCode === committeeCode)
              .map((d) => (
                <option key={d.code} value={d.code}>
                  {d.code} {d.name}
                  {d.status !== "active" ? " (사용 중지)" : ""}
                </option>
              ))}
          </select>
        </div>
      </FilterGrid>

      <div className="split">
        <nav className="codes-tree hide-phone" aria-label="부서 목록">
          {committees.map((c) => (
            <div key={c.code}>
              <div className="committee">
                {c.code} {c.name} {c.status !== "active" && <span className="badge warn">사용 중지</span>}
              </div>
              {departments
                .filter((d) => d.committeeCode === c.code)
                .map((d) => (
                  <button
                    key={d.code}
                    className={`list-item${d.code === deptCode ? " active" : ""}`}
                    onClick={() => setDeptCode(d.code)}
                  >
                    {d.code} {d.name} {d.status !== "active" && <span className="badge warn">사용 중지</span>}
                  </button>
                ))}
            </div>
          ))}
        </nav>

        <section>
          {notice && <p className={notice.ok ? "ok" : "error"} role="status">{notice.text}</p>}
          {!current ? (
            <div className="card muted">왼쪽(휴대폰은 위)에서 부서를 고르세요.</div>
          ) : (
            <div className="card">
              <h2 className="card-title">
                {current.code} {current.name}
              </h2>
              {current.status !== "active" && (
                <p className="warn">사용 중지된 부서입니다. 새 항목을 추가할 수 없습니다.</p>
              )}
              {current.status === "active" && (
                <AddItemForm
                  deptCode={current.code}
                  onAdd={(code, name) => run(async () => {
                    await createItem(current.code, code, name);
                    return `${code} ${name} 항목을 추가했습니다.`;
                  })}
                />
              )}
              <div className="row" style={{ margin: "0.5rem 0" }}>
                <label className="row">
                  <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
                  사용 중지된 항목도 보기 ({hiddenCount}개)
                </label>
              </div>
              {items.length === 0 && <p className="muted">항목이 없습니다.</p>}
              {items.map((i) => (
                <ItemRow key={i.code} item={i} run={run} />
              ))}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

function AddItemForm({ deptCode, onAdd }: { deptCode: string; onAdd: (code: string, name: string) => Promise<void> }) {
  const [suffix, setSuffix] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const valid = /^\d{2,6}$/.test(suffix) && name.trim().length > 0;
  return (
    <form
      className="inline-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!valid) return;
        setBusy(true);
        await onAdd(deptCode + suffix, name.trim());
        setBusy(false);
        setSuffix("");
        setName("");
      }}
    >
      <h3 className="card-title">새 항목 추가</h3>
      <FormGrid>
        <div className="field">
          <label htmlFor="new-code">코드</label>
          <div className="code-prefix">
            <span>{deptCode}</span>
            <input
              id="new-code"
              inputMode="numeric"
              placeholder="05"
              value={suffix}
              onChange={(e) => setSuffix(e.target.value.replace(/\D/g, ""))}
            />
          </div>
          <span className="hint">부서 번호 뒤에 숫자 두 자리 이상</span>
        </div>
        <div className="field">
          <label htmlFor="new-name">이름</label>
          <input id="new-name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
      </FormGrid>
      <button className="btn primary" disabled={!valid || busy}>
        {busy ? "추가하는 중…" : "추가"}
      </button>
    </form>
  );
}

function ItemRow({ item, run }: { item: ListedItem; run: (fn: () => Promise<string>) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(item.name);

  function remove() {
    const msg =
      item.usedCount === 0
        ? `${item.code} ${item.name}\n한 번도 쓰이지 않은 코드라 완전히 지워집니다. 삭제할까요?`
        : `${item.code} ${item.name}\n청구서에 ${item.usedCount}번 쓰인 코드라 지우지 않고 사용 중지합니다. 계속할까요?`;
    if (!window.confirm(msg)) return;
    void run(async () => {
      const r = await deleteItem(item.code);
      return r.action === "deleted" ? `${item.code} 항목을 지웠습니다.` : `${item.code} 항목을 사용 중지했습니다.`;
    });
  }

  return (
    <div className={`codes-item${item.active ? "" : " inactive"}`}>
      <span className="code">{item.code}</span>
      {editing ? (
        <form
          className="name"
          onSubmit={(e) => {
            e.preventDefault();
            setEditing(false);
            void run(async () => {
              await updateItem(item.code, { name: name.trim() });
              return `${item.code} 이름을 바꿨습니다.`;
            });
          }}
        >
          <InlineField
            action={
              <>
                <button className="btn primary" disabled={!name.trim()}>저장</button>
                <button type="button" className="btn" onClick={() => { setEditing(false); setName(item.name); }}>취소</button>
              </>
            }
          >
            <input className="ui-input" aria-label="새 이름" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
          </InlineField>
        </form>
      ) : (
        <span className="name">
          {item.name}{" "}
          {!item.active && <span className="badge warn">사용 중지</span>}{" "}
          {item.active && !item.claimable && <span className="badge">청구 화면에 숨김</span>}
        </span>
      )}
      <span className="muted">쓰인 횟수 {item.usedCount}</span>
      {!editing && (
        <span className="actions">
          <button className="btn" onClick={() => setEditing(true)}>이름 바꾸기</button>
          {item.active ? (
            <>
              <button
                className="btn"
                onClick={() => void run(async () => {
                  await updateItem(item.code, { claimable: !item.claimable });
                  return item.claimable ? `${item.code}을(를) 청구 화면에서 숨겼습니다.` : `${item.code}을(를) 청구 화면에 다시 보입니다.`;
                })}
              >
                {item.claimable ? "숨기기" : "보이기"}
              </button>
              <button
                className="btn"
                onClick={() => void run(async () => {
                  await updateItem(item.code, { active: false });
                  return `${item.code} 항목을 사용 중지했습니다.`;
                })}
              >
                사용 중지
              </button>
            </>
          ) : (
            <button
              className="btn"
              onClick={() => void run(async () => {
                await updateItem(item.code, { active: true });
                return `${item.code} 항목을 다시 켰습니다.`;
              })}
            >
              다시 켜기
            </button>
          )}
          {(item.active || item.usedCount === 0) && <button className="btn danger" onClick={remove}>삭제</button>}
        </span>
      )}
    </div>
  );
}
