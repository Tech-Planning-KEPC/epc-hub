// /admin/ocr — 영수증 자동 읽기 설정 (design 6.9.9): on/off, daily and monthly limits (code maximums 1,000 / 10,000),
// this Pacific day's and month's church-wide usage. Changes need a recent sign-in (admin TOTP) and are audited.
// The model and prompt version are changed by the operator with the settings script, not here (shown read-only;
// adminUpdateOcrSettings refuses them: scripts/seed-settings.ts --ocr-model / --ocr-prompt-version).
// Also shows the monthly 제출값 일치율 (6.9.7: how often a read value was submitted unchanged; not accuracy).
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { StaffLayout } from "../../components/StaffLayout";
import { ApiError, call } from "../../lib/api";
import { registerErrorTexts } from "../../lib/errors";
import { useReauth } from "../mail/Reauth";
import { PageTitle } from "../../ui";

export const ADMIN_OCR_PATH = "/admin/ocr";

registerErrorTexts({
  ocr_daily_limit_too_high: "하루 한도는 1,000번을 넘을 수 없습니다.",
  ocr_monthly_limit_too_high: "한 달 한도는 10,000번을 넘을 수 없습니다.",
  ocr_model_operator_only: "모델과 지시문 버전은 운영자가 설정 스크립트로 바꿉니다.",
});

interface OcrSettingsView {
  settings: { enabled: boolean; dailyLimit: number; monthlyLimit: number; model: string; promptVersion: string; generation: number };
  exists: boolean;
  usage: { day: string; month: string; dayCount: number; monthCount: number };
  maxDailyLimit: number;
  maxMonthlyLimit: number;
  /** stats/ocr-{month} for recent Pacific months, newest first (counts only). */
  matchStats?: MonthStats[];
}

type StatField = "totalCents" | "receiptDate" | "merchant";
interface MonthStats {
  month: string;
  receipts: number;
  categories: { off: number; noResult: number; unreadable: number; ok: number; partial: number };
  fields: Record<StatField, { suggested: number; matched: number }>;
}

const FIELD_TEXT: Record<StatField, string> = { totalCents: "금액", receiptDate: "날짜", merchant: "상호" };

/** "12/15 (80%)" or "—" when nothing was suggested (no denominator). */
export function matchRateText(c: { suggested: number; matched: number }): string {
  if (!c.suggested) return "—";
  return `${c.matched.toLocaleString()}/${c.suggested.toLocaleString()} (${Math.round((c.matched / c.suggested) * 100)}%)`;
}

function MatchStats({ months }: { months: MonthStats[] }) {
  return (
    <section className="card stack" aria-label="제출값 일치율">
      <h2>제출값 일치율 (달별, 태평양 시간 제출 기준)</h2>
      <p className="muted">
        자동으로 읽어 채운 값이 고치지 않고 그대로 제출된 비율입니다. 정확도가 아닙니다(정확도는 정답을 따로 확인한 시범 표본으로 잽니다). 읽어서 값을 채운 영수증만 분모에 넣습니다.
      </p>
      <div style={{ overflowX: "auto" }}>
        <table>
          <thead>
            <tr>
              <th scope="col">달</th>
              <th scope="col">제출 영수증</th>
              <th scope="col">읽음 / 일부 / 읽지 못함 / 결과 없음 / 켜지 않음</th>
              {(Object.keys(FIELD_TEXT) as StatField[]).map((f) => (
                <th key={f} scope="col">{FIELD_TEXT[f]} 일치</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {months.map((m) => (
              <tr key={m.month}>
                <th scope="row">{m.month}</th>
                <td>{m.receipts.toLocaleString()}</td>
                <td>
                  {m.categories.ok} / {m.categories.partial} / {m.categories.unreadable} / {m.categories.noResult} / {m.categories.off}
                </td>
                {(Object.keys(FIELD_TEXT) as StatField[]).map((f) => (
                  <td key={f}>{matchRateText(m.fields[f])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const msg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : "오류가 발생했습니다.");

function Inner() {
  const [view, setView] = useState<OcrSettingsView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [daily, setDaily] = useState("");
  const [monthly, setMonthly] = useState("");
  const reauth = useReauth();

  async function load() {
    try {
      const v = await call<OcrSettingsView>("adminGetOcrSettings", {});
      setView(v);
      setDaily(String(v.settings.dailyLimit));
      setMonthly(String(v.settings.monthlyLimit));
    } catch (e) {
      setErr(msg(e));
    }
  }
  useEffect(() => void load(), []);

  async function save(body: Record<string, unknown>, done: string) {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      await reauth.run(() => call("adminUpdateOcrSettings", body));
      setNotice(done);
      await load();
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(false);
    }
  }

  function toggle() {
    if (!view) return;
    const next = !view.settings.enabled;
    const q = next
      ? "영수증 자동 읽기를 켤까요? 청구자가 초안에서 직접 켠 경우에만 사진이 Google Cloud AI(미국)로 보내집니다."
      : "영수증 자동 읽기를 끌까요? 새 읽기와 전송이 바로 멈춥니다. 이미 보낸 요청의 결과는 저장하지 않습니다.";
    if (!confirm(q)) return;
    void save({ enabled: next }, next ? "자동 읽기를 켰습니다." : "자동 읽기를 껐습니다.");
  }

  function saveLimits(e: React.FormEvent) {
    e.preventDefault();
    if (!view) return;
    const d = Number(daily);
    const m = Number(monthly);
    if (!Number.isInteger(d) || d < 0 || d > view.maxDailyLimit) return setErr(`하루 한도는 0~${view.maxDailyLimit.toLocaleString()} 사이의 정수로 입력해 주세요.`);
    if (!Number.isInteger(m) || m < 0 || m > view.maxMonthlyLimit) return setErr(`한 달 한도는 0~${view.maxMonthlyLimit.toLocaleString()} 사이의 정수로 입력해 주세요.`);
    void save({ dailyLimit: d, monthlyLimit: m }, "한도를 바꿨습니다. 이후 예약부터 적용됩니다.");
  }

  return (
    <main className="page">
      <PageTitle>영수증 자동 읽기</PageTitle>
      {reauth.dialog}
      {err && <p className="error">{err}</p>}
      {notice && <p className="ok">{notice}</p>}
      {!view ? (
        <p>불러오는 중…</p>
      ) : (
        <div className="stack">
          <section className="card stack">
            <h2>상태</h2>
            <p>
              지금: <strong>{view.settings.enabled ? "켜짐" : "꺼짐"}</strong>
              {!view.exists && <span className="muted"> (설정 문서가 없어 꺼진 것으로 봅니다)</span>}
            </p>
            <p className="muted">
              모델 {view.settings.model} · 지시문 {view.settings.promptVersion} · 설정 세대 {view.settings.generation}
            </p>
            <div className="row">
              <button className={view.settings.enabled ? "btn" : "btn primary"} disabled={busy} onClick={toggle}>
                {view.settings.enabled ? "끄기" : "켜기"}
              </button>
            </div>
          </section>

          <section className="card stack">
            <h2>사용량 (교회 전체, 태평양 시간)</h2>
            <p>
              오늘({view.usage.day}) {view.usage.dayCount.toLocaleString()} / {view.settings.dailyLimit.toLocaleString()}번
            </p>
            <p>
              이번 달({view.usage.month}) {view.usage.monthCount.toLocaleString()} / {view.settings.monthlyLimit.toLocaleString()}번
            </p>
          </section>

          {view.matchStats && view.matchStats.length > 0 && <MatchStats months={view.matchStats} />}

          <form className="card stack" onSubmit={saveLimits}>
            <h2>한도 바꾸기</h2>
            <p className="muted">
              하루 최대 {view.maxDailyLimit.toLocaleString()}번, 한 달 최대 {view.maxMonthlyLimit.toLocaleString()}번까지 정할 수 있습니다. 이미 예약된 읽기는 취소하지 않습니다.
            </p>
            <label>
              하루 한도 <input type="number" min={0} max={view.maxDailyLimit} value={daily} onChange={(e) => setDaily(e.target.value)} />
            </label>
            <label>
              한 달 한도 <input type="number" min={0} max={view.maxMonthlyLimit} value={monthly} onChange={(e) => setMonthly(e.target.value)} />
            </label>
            <div className="row">
              <button className="btn primary" type="submit" disabled={busy}>
                한도 저장
              </button>
            </div>
          </form>
          <p>
            <Link to={PATHS.adminAudit}>감사 기록 보기</Link>
          </p>
        </div>
      )}
    </main>
  );
}

export default function AdminOcrSettings() {
  return (
    <StaffLayout allow={["admin"]}>
      <Inner />
    </StaffLayout>
  );
}
