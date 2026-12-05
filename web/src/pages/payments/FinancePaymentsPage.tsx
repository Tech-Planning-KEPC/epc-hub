// /finance/payments: 수표 발송 대기 목록·수표 발송, 입금 대기 목록·대리 완료·무효 (design 8.2, 8.5).
import { useRef, useState } from "react";
import { StaffLayout } from "../../components/StaffLayout";
import { PendingTab } from "./PendingTab";
import { SentTab } from "./SentTab";
import { PageTitle } from "../../ui";
import "./payments.css";

const tabs = [
  { id: "pending", label: "수표 발송 대기" },
  { id: "sent", label: "입금 대기·기록" },
] as const;
type Tab = typeof tabs[number]["id"];

export default function FinancePaymentsPage() {
  const [tab, setTab] = useState<Tab>("pending");
  const [visitedSent, setVisitedSent] = useState(false);
  const [reload, setReload] = useState({ pending: 0, sent: 0 });
  const [working, setWorking] = useState(false);
  const buttons = useRef<Record<Tab, HTMLButtonElement | null>>({ pending: null, sent: null });

  function open(next: Tab) {
    if (working || tab === next) return;
    if (next === "sent") setVisitedSent(true);
    setReload((prev) => ({ ...prev, [next]: prev[next] + 1 }));
    setTab(next);
  }

  return (
    <StaffLayout allow={["finance"]}>
      <main className="page">
        <PageTitle>수표 발송과 입금</PageTitle>
        <p className="muted">승인이 끝난 청구는 수표를 발송하고, 발송한 수표는 입금 또는 무효 상태를 기록하세요.</p>
        <div className="row pay-tabs" role="tablist" aria-label="수표 업무">
          {tabs.map(({ id, label }) => (
            <button key={id} ref={(el) => { buttons.current[id] = el; }}
              id={`payment-tab-${id}`} role="tab" aria-controls={`payment-panel-${id}`}
              aria-selected={tab === id} aria-disabled={working ? true : undefined}
              tabIndex={tab === id ? 0 : -1} className={tab === id ? "btn on" : "btn"}
              onClick={() => open(id)} onKeyDown={(event) => {
                const next = event.key === "Home" ? "pending" : event.key === "End" ? "sent"
                  : event.key === "ArrowLeft" || event.key === "ArrowRight" ? (id === "pending" ? "sent" : "pending") : null;
                if (!next) return;
                event.preventDefault();
                if (working) return;
                open(next);
                buttons.current[next]?.focus();
              }}>{label}</button>
          ))}
        </div>
        <div role="tabpanel" id="payment-panel-pending" aria-labelledby="payment-tab-pending" hidden={tab !== "pending"}>
          <PendingTab reloadKey={reload.pending} onWorking={setWorking} onSent={() => setReload((p) => ({ ...p, sent: p.sent + 1 }))} />
        </div>
        <div role="tabpanel" id="payment-panel-sent" aria-labelledby="payment-tab-sent" hidden={tab !== "sent"}>
          {visitedSent && <SentTab reloadKey={reload.sent} onWorking={setWorking} onPaymentChanged={() => setReload((p) => ({ ...p, pending: p.pending + 1 }))} />}
        </div>
      </main>
    </StaffLayout>
  );
}
