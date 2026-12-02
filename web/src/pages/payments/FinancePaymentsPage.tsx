// /finance/payments: 수표 발송 대기 목록·수표 발송, 디파짓 대기 목록·대리 완료·무효 (design 8.2).
import { useState } from "react";
import { StaffLayout } from "../../components/StaffLayout";
import { PendingTab } from "./PendingTab";
import { SentTab } from "./SentTab";
import { PageTitle } from "../../ui";
import "./payments.css";

export default function FinancePaymentsPage() {
  const [tab, setTab] = useState<"pending" | "sent">("pending");
  const [sentReload, setSentReload] = useState(0);
  return (
    <StaffLayout allow={["finance"]}>
      <main className="page">
        <PageTitle>수표 발송과 디파짓</PageTitle>
        <div className="row pay-tabs" role="tablist">
          <button role="tab" aria-selected={tab === "pending"} className={tab === "pending" ? "btn on" : "btn"} onClick={() => setTab("pending")}>
            수표 발송 대기
          </button>
          <button role="tab" aria-selected={tab === "sent"} className={tab === "sent" ? "btn on" : "btn"} onClick={() => setTab("sent")}>
            디파짓 대기·기록
          </button>
        </div>
        {tab === "pending" ? <PendingTab onSent={() => setSentReload((n) => n + 1)} /> : <SentTab reloadKey={sentReload} />}
      </main>
    </StaffLayout>
  );
}
