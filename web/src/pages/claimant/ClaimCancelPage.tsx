// /claim/cancel#t=<cancel token> — 반려된 청구 취소 (design.md 6.6 취소와 방치, 8.3). Email re-check by code only
// (never a remembered device), optional reason, and a destructive confirmation Sheet; opening the link changes nothing.
import { useEffect, useState } from "react";
import { PATHS } from "@shared/urls";
import { formatCents } from "@shared/money";
import { call, ApiError } from "../../lib/api";
import { AppHeader, BottomBar, Button, ChoiceTiles, Field, LinkButton, Notice, PageTitle, Section, Sheet, Skeleton } from "../../ui";
import { useHashToken } from "./lib/hashToken";
import { ensureAnonymous, StaffSessionError } from "./lib/anon";
import { EmailVerify } from "./components/EmailVerify";
import { KakaoNotice } from "./components/KakaoNotice";
import { StaffNotice } from "./components/StaffNotice";
import { RequestLinks } from "./components/RequestLinks";
import "./view.css";

interface Start {
  draftId: string;
  maskedEmail: string;
  claimNo: string;
  round: number;
  totalCents: number;
  departmentName: string;
}

const REASONS = ["다시 새로 청구하겠습니다", "청구하지 않기로 했습니다", "잘못 제출했습니다"];
type ReasonChoice = string; // one of REASONS or "other"

export default function ClaimCancelPage() {
  const token = useHashToken();
  const [start, setStart] = useState<Start | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const [choice, setChoice] = useState<ReasonChoice | null>(null);
  const [other, setOther] = useState("");
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (!token) return setErr("취소 링크가 없습니다. 반려 메일의 [청구 취소] 링크로 들어와 주세요.");
    (async () => {
      try {
        await ensureAnonymous();
        setStart(await call<Start>("startClaimCancel", { token }));
      } catch (e) {
        setErr(e instanceof StaffSessionError ? "staff" : e instanceof ApiError ? e.message : "지금은 열 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
      }
    })();
  }, [token]);

  async function cancel() {
    if (!start || !token) return;
    setBusy(true);
    setErr(null);
    try {
      const reason = choice === "other" ? other.trim() : choice ?? "";
      await call("cancelClaim", { token, draftId: start.draftId, reason: reason || null });
      setDone(true);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "취소하지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  return (
    <>
      <AppHeader linkTo="/" />
      <main className="page narrow claimant-page view-page">
        <PageTitle>청구 취소</PageTitle>
        <KakaoNotice />
        {err === "staff" && <StaffNotice />}
        {err && err !== "staff" && (
          <>
            <Notice tone="error" live>{err}</Notice>
            {!start && <RequestLinks title="새 링크 받기" />}
          </>
        )}
        {!start && !err && token && <Skeleton rows={2} />}

        {start && !done && (
          <div className="view-detail">
            <Section>
              <div className="view-head">
                <strong className="view-claimno">{start.claimNo}</strong>
                {start.round > 1 && <span className="ui-badge cancelled">{start.round}회차</span>}
              </div>
              <div className="muted">{start.departmentName} · {formatCents(start.totalCents)}</div>
            </Section>

            {!verified && (
              <EmailVerify mode="cancel" draftId={start.draftId} maskedEmail={start.maskedEmail} publicDevice={false} onVerified={() => setVerified(true)} />
            )}

            {verified && (
              <>
                <Section>
                  <ChoiceTiles
                    legend="취소 이유 (선택)"
                    value={choice}
                    onChange={setChoice}
                    options={[...REASONS.map((r) => ({ value: r, label: r })), { value: "other", label: "기타" }]}
                  />
                  {choice === "other" && (
                    <Field label="이유" optional>
                      <input maxLength={200} value={other} onChange={(e) => setOther(e.target.value)} placeholder="이유를 적어 주세요" />
                    </Field>
                  )}
                </Section>
                <BottomBar>
                  <LinkButton variant="secondary" to={PATHS.home}>취소하지 않기</LinkButton>
                  <Button variant="danger-solid" block={false} onClick={() => setAsking(true)} disabled={busy}>청구 취소하기</Button>
                </BottomBar>
              </>
            )}
          </div>
        )}

        {start && (
          <Sheet
            open={asking}
            destructive
            title={`청구 ${start.claimNo}를 취소할까요?`}
            confirmLabel="취소하기"
            cancelLabel="돌아가기"
            busy={busy}
            onConfirm={() => void cancel()}
            onCancel={() => setAsking(false)}
          >
            <p>취소하면 이 청구는 더 진행되지 않습니다.</p>
          </Sheet>
        )}

        {done && (
          <Section className="done-card" title="청구를 취소했습니다" role="status">
            <div className="view-action-buttons">
              <LinkButton variant="secondary" to={PATHS.claimNew}>새 청구서 쓰기</LinkButton>
            </div>
          </Section>
        )}
      </main>
    </>
  );
}
