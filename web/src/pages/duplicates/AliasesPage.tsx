// /finance/aliases — 상호 별칭 관리 (design 6.8 ③). Names in one group are treated as the same store when
// showing reference candidates. They never block or allow a submission.
import { useEffect, useState } from "react";
import { StaffLayout } from "../../components/StaffLayout";
import { call, ApiError } from "../../lib/api";
import type { AliasItem } from "./types";
import "./duplicates.css";
import { PageTitle } from "../../ui";

interface Editing {
  id?: string;
  label: string;
  names: string;
}

const splitNames = (s: string) => s.split(/\n|,/).map((x) => x.trim()).filter(Boolean);

export default function AliasesPage() {
  const [items, setItems] = useState<AliasItem[] | null>(null);
  const [edit, setEdit] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState("");

  async function load() {
    try {
      setItems((await call<{ items: AliasItem[] }>("listMerchantAliases", {})).items);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "목록을 불러오지 못했습니다.");
    }
  }
  useEffect(() => {
    void load();
  }, []);

  async function save() {
    if (!edit) return;
    setBusy(true);
    setError(null);
    try {
      await call("upsertMerchantAlias", { id: edit.id, label: edit.label.trim(), names: splitNames(edit.names) });
      setEdit(null);
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "저장하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  async function remove(a: AliasItem) {
    if (!confirm(`"${a.label}" 별칭 묶음을 지울까요?`)) return;
    setBusy(true);
    setError(null);
    try {
      await call("deleteMerchantAlias", { id: a.id });
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "지우지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  const shown = (items ?? []).filter(
    (a) => !q.trim() || a.label.toLowerCase().includes(q.toLowerCase()) || a.names.some((n) => n.toLowerCase().includes(q.toLowerCase())),
  );
  const names = edit ? splitNames(edit.names) : [];

  return (
    <StaffLayout allow={["finance"]}>
      <main className="page narrow stack">
        <PageTitle>상호 별칭</PageTitle>
        <p className="muted" style={{ margin: 0 }}>
          같은 가게의 다른 표기(예: Costco, Costco Wholesale)를 한 묶음으로 등록합니다. 중복 비교 화면에서 참고 후보로만 쓰이고, 제출을 막거나 허용하지는 않습니다.
        </p>
        {error && <div className="error">{error}</div>}

        {edit ? (
          <div className="card stack">
            <div className="field">
              <label htmlFor="alias-label">묶음 이름</label>
              <input id="alias-label" value={edit.label} maxLength={60} onChange={(e) => setEdit({ ...edit, label: e.target.value })} />
            </div>
            <div className="field">
              <label htmlFor="alias-names">같은 가게로 볼 상호 (한 줄에 하나, 2~20개)</label>
              <textarea id="alias-names" rows={5} value={edit.names} onChange={(e) => setEdit({ ...edit, names: e.target.value })} />
              <span className="hint">대소문자, 지점 번호(#123), INC·LLC 같은 표기는 자동으로 무시합니다.</span>
            </div>
            <div className="row">
              <button className="btn primary" disabled={busy || !edit.label.trim() || names.length < 2 || names.length > 20} onClick={() => void save()}>
                저장
              </button>
              <button className="btn" onClick={() => setEdit(null)}>
                취소
              </button>
            </div>
          </div>
        ) : (
          <div className="row">
            <button className="btn primary" onClick={() => setEdit({ label: "", names: "" })}>
              새 별칭 묶음
            </button>
            <span className="spacer" />
            <input aria-label="찾기" placeholder="상호 찾기" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
        )}

        {items === null ? (
          <div className="muted">불러오는 중…</div>
        ) : shown.length === 0 ? (
          <div className="muted">등록된 별칭이 없습니다.</div>
        ) : (
          <div className="ui-table-scroll table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>묶음</th>
                  <th>상호</th>
                  <th className="hide-phone">수정</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shown.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <strong>{a.label}</strong>
                    </td>
                    <td>{a.names.join(", ")}</td>
                    <td className="hide-phone muted">
                      {a.updatedAt ? new Date(a.updatedAt).toLocaleDateString("ko-KR") : ""} {a.updatedBy}
                    </td>
                    <td>
                      <div className="row">
                        <button className="btn" disabled={busy} onClick={() => setEdit({ id: a.id, label: a.label, names: a.names.join("\n") })}>
                          고치기
                        </button>
                        <button className="btn danger" disabled={busy} onClick={() => void remove(a)}>
                          지우기
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </main>
    </StaffLayout>
  );
}
