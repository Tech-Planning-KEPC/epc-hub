// 수표 발송 대기 목록과 수표 발송 처리 (design 8.2). Claims are grouped by payee + destination + claimant email;
// only claims of one group can be bundled into one check (max 20).
import { useEffect, useMemo, useState } from "react";
import { formatCents, parseDollarsToCents } from "@shared/money";
import { pacificDate } from "@shared/time";
import { PATHS } from "@shared/urls";
import { Link } from "react-router-dom";
import { call, ApiError } from "../../lib/api";
import { newRequestKey } from "./Modal";
import { BottomBar, Button, Empty, Field, Notice, Section, Skeleton } from "../../ui";
import type { PendingGroup } from "./types";

const MAX_PER_CHECK = 20;

export function PendingTab({ onSent }: { onSent: () => void }) {
  const [groups, setGroups] = useState<PendingGroup[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [groupKey, setGroupKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  async function load() {
    setLoadError(null);
    try {
      const r = await call<{ groups: PendingGroup[] }>("listCheckPendingClaims", {});
      setGroups(r.groups);
    } catch (e) {
      setLoadError(e instanceof ApiError ? e.message : "목록을 불러오지 못했습니다.");
    }
  }
  useEffect(() => void load(), []);

  const group = groups?.find((g) => g.key === groupKey) ?? null;

  function toggle(g: PendingGroup, claimId: string) {
    const next = new Set(g.key === groupKey ? selected : []);
    if (next.has(claimId)) next.delete(claimId);
    else if (next.size < MAX_PER_CHECK) next.add(claimId);
    setGroupKey(g.key);
    setSelected(next);
  }

  function selectGroup(g: PendingGroup) {
    const ids = g.claims.filter((c) => c.blockedByVoid.length === 0).slice(0, MAX_PER_CHECK).map((c) => c.claimId);
    setGroupKey(g.key);
    setSelected(new Set(ids));
  }

  if (loadError) return <Notice tone="error">{loadError}</Notice>;
  if (!groups) return <Skeleton rows={3} variant="row" />;

  return (
    <div className="pay-split">
      <section aria-labelledby="pay-pending-title">
        <div className="row pay-list-head">
          <h2 id="pay-pending-title" className="spacer">발송 대기 ({groups.reduce((n, g) => n + g.claims.length, 0)}건)</h2>
          <Button variant="text" onClick={() => void load()}>새로 고침</Button>
        </div>
        {groups.length === 0 && <div className="ui-list"><Empty>수표 발송을 기다리는 청구가 없습니다.</Empty></div>}
        {groups.map((g) => (
          <div key={g.key} className={g.key === groupKey ? "card pay-group selected" : "card pay-group"}>
            <div className="row pay-group-head">
              <strong className="spacer">{g.payeeNameEn}</strong>
              <strong className="pay-amount">{formatCents(g.totalCents)}</strong>
            </div>
            <div className="muted">
              {g.delivery === "mail" ? `우편: ${g.address || "(주소 없음)"}` : "교회에서 수령"} · {g.claimantEmail}
            </div>
            <ul className="pay-claims">
              {g.claims.map((c) => {
                const blocked = c.blockedByVoid.length > 0;
                return (
                  <li key={c.claimId}>
                    <label className={blocked ? "row pay-claim blocked" : "row pay-claim"}>
                      <input
                        type="checkbox"
                        disabled={blocked}
                        checked={g.key === groupKey && selected.has(c.claimId)}
                        onChange={() => toggle(g, c.claimId)}
                      />
                      <span className="spacer">
                        <Link to={PATHS.approverClaim(c.claimId)}>{c.claimNo}</Link>
                        {c.round > 1 && <span className="badge">{c.round}회차</span>} {c.departmentName} · {c.claimantNameKo}
                      </span>
                      <span className="pay-amount">{formatCents(c.totalCents)}</span>
                    </label>
                    {blocked && (
                      <div className="warn pay-blocked">
                        이전 수표 {c.blockedByVoid.join(", ")}번이 무효 처리된 뒤 회수·지급 중지 확인이 아직 없습니다. [디파짓 대기·기록] 탭에서 먼저 기록해 주세요.
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            <Button onClick={() => selectGroup(g)}>이 수취인 모두 선택</Button>
          </div>
        ))}
      </section>
      <section className="pay-panel" aria-label="수표 발송">
        {group && selected.size > 0 ? (
          <SendForm
            key={`${group.key}:${[...selected].sort().join()}`}
            group={group}
            claimIds={[...selected]}
            onDone={() => {
              setSelected(new Set());
              setGroupKey(null);
              void load();
              onSent();
            }}
          />
        ) : (
          <div className="ui-section hide-phone">
            <Empty icon="check-card">왼쪽 목록에서 한 수표로 보낼 청구를 고르세요. 같은 수취인·보낼 곳·청구인 이메일끼리만 묶을 수 있습니다.</Empty>
          </div>
        )}
      </section>
    </div>
  );
}

function SendForm({ group, claimIds, onDone }: { group: PendingGroup; claimIds: string[]; onDone: () => void }) {
  // One request key per form instance: a retried click after a lost response is processed only once (6.4).
  const [requestKey] = useState(newRequestKey);
  const [checkNumber, setCheckNumber] = useState("");
  const [issuedDate, setIssuedDate] = useState(() => pacificDate(new Date()));
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const claims = group.claims.filter((c) => claimIds.includes(c.claimId));
  const total = useMemo(() => claims.reduce((s, c) => s + c.totalCents, 0), [claims]);
  const amountCents = parseDollarsToCents(amount);
  const amountOk = amountCents === total;
  const numberOk = /^[\d\s-]+$/.test(checkNumber) && /[1-9]/.test(checkNumber);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const r = await call<{ checkNumber: string }>("sendPayment", {
        idempotencyKey: requestKey,
        claimIds,
        checkNumber,
        issuedDate,
        confirmedTotalCents: amountCents,
        memo: memo.trim() || undefined,
      });
      setResult(`수표 ${r.checkNumber}번을 발송 처리했습니다. 청구인에게 안내 메일이 갑니다.`);
      setTimeout(onDone, 1200);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "처리하지 못했습니다. 다시 시도해 주세요.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="수표 발송" className="pay-send">
      {/* Summary of the chosen claims (8.3.4 ⑬); a light box, not a nested card. */}
      <div className="pay-summary">
        <div className="pay-summary-payee">
          수표 수취인: <strong>{group.payeeNameEn}</strong>
        </div>
        <div>보낼 곳: {group.delivery === "mail" ? group.address : "교회에서 수령"}</div>
        <div className="muted">청구 {claims.length}건: {claims.map((c) => c.claimNo).join(", ")}</div>
        <div className="pay-summary-total">
          합계: <strong>{formatCents(total)}</strong>
        </div>
      </div>
      <Field label="수표 번호" hint="숫자만 넣습니다. 앞의 0은 빼고 저장합니다. 이미 쓴 번호(무효 수표 포함)는 쓸 수 없습니다.">
        <input id="checkNumber" inputMode="numeric" value={checkNumber} onChange={(e) => setCheckNumber(e.target.value)} />
      </Field>
      <Field label="발행일">
        <input id="issuedDate" type="date" value={issuedDate} onChange={(e) => setIssuedDate(e.target.value)} />
      </Field>
      <Field label="수표에 쓴 금액 (확인)" error={amount && !amountOk ? `합계 ${formatCents(total)}와 다릅니다.` : undefined}>
        <input id="amount" inputMode="decimal" placeholder="예: 123.45" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </Field>
      <Field label="메모" optional>
        <input id="memo" maxLength={200} value={memo} onChange={(e) => setMemo(e.target.value)} />
      </Field>
      {error && <Notice tone="error" live>{error}</Notice>}
      {result && <Notice tone="success" live>{result}</Notice>}
      {/* Phones: fixed bottom bar; computers: end of the panel. */}
      <BottomBar summary={<>청구 {claims.length}건 · <strong>{formatCents(total)}</strong></>}>
        <Button variant="primary" block={false} disabled={busy || !amountOk || !numberOk || !!result} onClick={() => void submit()}>
          {busy ? "처리 중…" : `수표 발송 (${formatCents(total)})`}
        </Button>
      </BottomBar>
    </Section>
  );
}
