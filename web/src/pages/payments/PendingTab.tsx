// 수표 발송 대기 목록과 수표 발송 처리 (design 8.2, 8.5).
import { useEffect, useRef, useState } from "react";
import { formatCents, parseDollarsToCents } from "@shared/money";
import { pacificDate } from "@shared/time";
import { PATHS } from "@shared/urls";
import { Link } from "react-router-dom";
import { call, ApiError } from "../../lib/api";
import { newRequestKey } from "./Modal";
import { BottomBar, Button, Empty, Field, Notice, Section, Skeleton } from "../../ui";
import type { PaymentRow, PendingGroup } from "./types";
import { paymentOutcomeUnknown, usePaymentList } from "./usePaymentList";

const MAX_PER_CHECK = 20;

const eligibleIds = (group: PendingGroup) => group.claims.filter((claim) => !claim.blockedByVoid.length).map((claim) => claim.claimId);

function selectionFingerprint(group: PendingGroup, ids: Set<string>) {
  return JSON.stringify([group.key, group.payeeNameEn, group.delivery, group.address, group.claimantEmail,
    group.claims.filter((c) => ids.has(c.claimId))
      .map((c) => [c.claimId, c.round, c.totalCents, [...c.blockedByVoid].sort()])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  ]);
}

export function PendingTab({ reloadKey, onWorking, onSent }: {
  reloadKey: number;
  onWorking: (working: boolean) => void;
  onSent: () => void;
}) {
  const { rows: groups, error: loadError, loading, load } = usePaymentList<"groups", PendingGroup>("listCheckPendingClaims", "groups", reloadKey);
  const [selection, setSelection] = useState<{ group: PendingGroup; ids: Set<string>; fingerprint: string } | null>(null);
  const [unsettled, setUnsettled] = useState(false);
  const [working, setWorking] = useState(false);
  const [flash, setFlash] = useState("");
  const [changedNotice, setChangedNotice] = useState(false);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const formHeading = useRef<HTMLHeadingElement>(null);
  const flashRef = useRef<HTMLDivElement>(null);
  const group = groups?.find((g) => g.key === selection?.group.key);
  const displayGroup = unsettled ? selection?.group : group;
  const selected = selection?.ids;
  const displayIds = displayGroup && selected
    ? unsettled ? [...selected] : eligibleIds(displayGroup).filter((id) => selected.has(id))
    : [];
  const changed = !!selection && !!group && selectionFingerprint(group, selection.ids) !== selection.fingerprint;
  const selectedTotal = displayGroup?.claims.reduce((total, claim) => total + (displayIds.includes(claim.claimId) ? claim.totalCents : 0), 0) ?? 0;
  const stale = loading || !!loadError;
  const lock = stale || working || unsettled;

  useEffect(() => {
    if (stale || unsettled || !selection) return;
    if (!group || !displayIds.length) {
      setSelection(null);
      setChangedNotice(true);
    }
  }, [stale, unsettled, selection, group, displayIds.length]);

  useEffect(() => {
    if (flash) flashRef.current?.focus();
  }, [flash]);

  function select(g: PendingGroup, ids: Set<string>) {
    if (lock) return;
    setFlash("");
    setChangedNotice(false);
    setSelection(ids.size ? { group: g, ids, fingerprint: selectionFingerprint(g, ids) } : null);
  }

  function toggle(g: PendingGroup, claimId: string) {
    const next = new Set(g.key === group?.key ? eligibleIds(g).filter((id) => selected?.has(id)) : []);
    if (next.has(claimId)) next.delete(claimId);
    else if (next.size < MAX_PER_CHECK) next.add(claimId);
    select(g, next);
  }

  function setActionWorking(value: boolean) {
    setWorking(value);
    onWorking(value);
  }

  function finish(message: string) {
    setFlash(message);
    setUnsettled(false);
    setSelection(null);
    void load();
    onSent();
  }

  return (
    <div className="pay-split">
      <section aria-labelledby="pay-pending-title" aria-busy={loading}>
        <div className="row pay-list-head">
          <h2 id="pay-pending-title" ref={listHeading} tabIndex={-1} className="spacer">
            발송 대기{groups && ` (${groups.reduce((n, g) => n + g.claims.length, 0)}건)`}
          </h2>
          <Button variant="text" disabled={loading || working} onClick={() => void load()}>새로 고침</Button>
        </div>
        {loadError && <Notice tone="error" live>
          {groups ? "최신 목록을 가져오지 못했습니다. 발송 전에 다시 확인해 주세요." : loadError}{" "}
          <Button variant="text" disabled={working} onClick={() => void load()}>다시 시도</Button>
        </Notice>}
        {loading && (groups ? <p role="status">최신 발송 목록을 확인하는 중입니다.</p> : <Skeleton rows={3} variant="row" />)}
        {changedNotice && <Notice tone="warn" live>선택한 청구가 발송 대기에서 사라졌거나 차단되었습니다. 목록에서 다시 선택해 주세요.</Notice>}
        {flash && <div ref={flashRef} tabIndex={-1}><Notice tone="success" live>{flash}</Notice></div>}
        {groups?.length === 0 && <div className="ui-list"><Empty>수표 발송을 기다리는 청구가 없습니다.</Empty></div>}
        {groups?.map((g) => {
          const eligible = eligibleIds(g);
          const selectedHere = g.key === group?.key ? eligible.filter((id) => selected?.has(id)) : [];
          const blockedCount = g.claims.length - eligible.length;
          return (
            <div key={g.key} className={selectedHere.length ? "card pay-group selected" : "card pay-group"}>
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
                  const checked = selectedHere.includes(c.claimId);
                  return (
                    <li key={c.claimId}>
                      <label className={blocked ? "row pay-claim blocked" : "row pay-claim"}>
                        <input type="checkbox" disabled={lock || blocked || (!checked && selectedHere.length >= MAX_PER_CHECK)}
                          checked={checked} onChange={() => toggle(g, c.claimId)} />
                        <span className="spacer">
                          <Link to={PATHS.approverClaim(c.claimId)}>{c.claimNo}</Link>
                          {c.round > 1 && <span className="badge">{c.round}회차</span>} {c.departmentName} · {c.claimantNameKo}
                        </span>
                        <span className="pay-amount">{formatCents(c.totalCents)}</span>
                      </label>
                      {blocked && (
                        <div className="warn pay-blocked">
                          이전 수표 {c.blockedByVoid.join(", ")}번이 무효 처리된 뒤 회수·지급 중지 확인이 아직 없습니다. [입금 대기·기록] 탭에서 먼저 기록해 주세요.
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
              <Button disabled={lock || !eligible.length} onClick={() => select(g, new Set(eligible.slice(0, MAX_PER_CHECK)))}>
                {eligible.length > MAX_PER_CHECK ? `발송 가능 ${eligible.length}건 중 처음 ${MAX_PER_CHECK}건 선택`
                  : `발송 가능 ${eligible.length}건 선택`}
              </Button>
              {blockedCount > 0 && <p className="muted">이전 수표 확인 필요 {blockedCount}건 제외</p>}
              {selectedHere.length > 0 && <div className="pay-mobile-jump row">
                <span>선택 {displayIds.length}건 · <strong>{formatCents(selectedTotal)}</strong></span>
                <Button variant="secondary" onClick={() => {
                  const heading = formHeading.current;
                  heading?.scrollIntoView({ block: "start" });
                  heading?.focus({ preventScroll: true });
                }}>발송 정보 입력</Button>
              </div>}
            </div>
          );
        })}
      </section>
      <section className="pay-panel" aria-label="수표 발송">
        {displayGroup && displayIds.length ? (
          <>
            {changed && !unsettled && group && <Notice tone="warn" live>
              선택한 청구의 금액, 회차 또는 발송 상태가 바뀌었습니다. 목록을 확인해 주세요.{" "}
              <Button variant="secondary" disabled={stale} onClick={() => select(group, new Set(displayIds))}>변경된 청구 확인</Button>
            </Notice>}
            <SendForm key={selection!.fingerprint} heading={formHeading}
              group={displayGroup} claimIds={displayIds} stale={stale || (!unsettled && changed)}
              onWorking={setActionWorking} onUnsettled={setUnsettled} onDone={finish} />
          </>
        ) : !loading && !loadError ? (
          <div className="ui-section hide-phone">
            <Empty icon="check-card">왼쪽 목록에서 한 수표로 보낼 청구를 고르세요. 같은 수취인·보낼 곳·청구인 이메일끼리만 묶을 수 있습니다.</Empty>
          </div>
        ) : null}
      </section>
    </div>
  );
}

interface SendRequest {
  idempotencyKey: string;
  claimIds: string[];
  checkNumber: string;
  issuedDate: string;
  confirmedTotalCents: number;
  memo?: string;
}

function SendForm({ group, claimIds, stale, onWorking, onUnsettled, onDone, heading }: {
  group: PendingGroup;
  claimIds: string[];
  stale: boolean;
  onWorking: (working: boolean) => void;
  onUnsettled: (value: boolean) => void;
  onDone: (message: string) => void;
  heading: React.RefObject<HTMLHeadingElement | null>;
}) {
  const [checkNumber, setCheckNumber] = useState("");
  const [issuedDate, setIssuedDate] = useState(() => pacificDate(new Date()));
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<SendRequest | null>(null);
  const [verifiedMissing, setVerifiedMissing] = useState(false);
  const inFlight = useRef(false);

  const claims = group.claims.filter((c) => claimIds.includes(c.claimId));
  const total = claims.reduce((s, c) => s + c.totalCents, 0);
  const amountCents = parseDollarsToCents(amount);
  const amountOk = amountCents === total;
  const normalizedNumber = checkNumber.replace(/[\s-]/g, "");
  const numberOk = /^\d{1,15}$/.test(normalizedNumber) && /[1-9]/.test(normalizedNumber);

  function start() {
    inFlight.current = true;
    setBusy(true);
    onWorking(true);
    setError(null);
  }

  function end() {
    inFlight.current = false;
    setBusy(false);
    onWorking(false);
  }

  async function submit(request: SendRequest) {
    if (inFlight.current) return;
    start();
    onUnsettled(true);
    setVerifiedMissing(false);
    try {
      const r = await call<{ checkNumber: string }>("sendPayment", request);
      onDone(`수표 ${r.checkNumber}번을 발송 처리했습니다. 청구인에게 안내 메일이 갑니다.`);
    } catch (e) {
      if (paymentOutcomeUnknown(e) || unconfirmed) {
        setUnconfirmed(request);
        setError("발송 결과를 확인하지 못했습니다. 같은 수표를 다시 작성하기 전에 발송 기록을 확인해 주세요.");
      } else {
        onUnsettled(false);
        setError(e instanceof ApiError ? e.message : "처리하지 못했습니다.");
      }
    } finally {
      end();
    }
  }

  async function checkResult() {
    if (!unconfirmed || inFlight.current) return;
    start();
    setVerifiedMissing(false);
    try {
      const { payments } = await call<{ payments: PaymentRow[] }>("listPayments", {});
      const number = unconfirmed.checkNumber.replace(/[\s-]/g, "").replace(/^0+/, "");
      const row = payments.find((entry) => entry.checkNumber === number);
      if (!row) {
        setVerifiedMissing(true);
        setError("조회에서 같은 번호의 수표를 찾지 못했습니다. 필요하면 처음과 정확히 같은 요청만 다시 보낼 수 있습니다.");
      } else if (row.claimIds.length === unconfirmed.claimIds.length && row.claimIds.every((id) => unconfirmed.claimIds.includes(id)) &&
        row.totalCents === unconfirmed.confirmedTotalCents && row.issuedDate === unconfirmed.issuedDate &&
        row.memo === (unconfirmed.memo ?? "") && row.status !== "void") {
        onDone(`최신 기록에서 수표 ${row.checkNumber}번의 ${row.status === "deposited" ? "입금 완료" : "발송"}을 확인했습니다.`);
      } else {
        setError("같은 번호의 수표 기록이 있으나 요청 내용이나 상태가 다릅니다. 입금 대기·기록에서 최신 상태를 확인해 주세요.");
      }
    } catch {
      setError("수표 기록을 확인하지 못했습니다. 다시 확인해 주세요.");
    } finally {
      end();
    }
  }

  const fieldsLocked = stale || busy || !!unconfirmed;
  return (
    <Section className="pay-send">
      <h2 ref={heading} tabIndex={-1}>수표 발송</h2>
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
        <input id="checkNumber" inputMode="numeric" value={checkNumber} disabled={fieldsLocked} onChange={(e) => setCheckNumber(e.target.value)} />
      </Field>
      <Field label="발행일">
        <input id="issuedDate" type="date" value={issuedDate} disabled={fieldsLocked} onChange={(e) => setIssuedDate(e.target.value)} />
      </Field>
      <Field label="수표에 쓴 금액 (확인)" error={amount && !amountOk ? `합계 ${formatCents(total)}와 다릅니다.` : undefined}>
        <input id="amount" inputMode="decimal" placeholder="예: 123.45" value={amount} disabled={fieldsLocked} onChange={(e) => setAmount(e.target.value)} />
      </Field>
      <Field label="메모" optional>
        <input id="memo" maxLength={200} value={memo} disabled={fieldsLocked} onChange={(e) => setMemo(e.target.value)} />
      </Field>
      {error && <Notice tone={unconfirmed ? "warn" : "error"} live>{error}</Notice>}
      <BottomBar summary={<>청구 {claims.length}건 · <strong>{formatCents(total)}</strong></>}>
        {unconfirmed ? <>
          <Button variant="secondary" onClick={() => void checkResult()} disabled={busy}>발송 결과 다시 확인</Button>
          {verifiedMissing && <Button variant="primary" block={false} disabled={stale || busy}
            onClick={() => void submit(unconfirmed)}>같은 요청 다시 보내기</Button>}
        </> : (
          <Button variant="primary" block={false} busy={busy} disabled={stale || !amountOk || !numberOk}
            onClick={() => {
              if (amountCents === null || stale || busy) return;
              void submit({ idempotencyKey: newRequestKey(), claimIds, checkNumber, issuedDate,
                confirmedTotalCents: amountCents, memo: memo.trim() || undefined });
            }}>
            {`수표 발송 (${formatCents(total)})`}
          </Button>
        )}
      </BottomBar>
    </Section>
  );
}
