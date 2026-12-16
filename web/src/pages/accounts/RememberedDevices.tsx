// 내 정보 → "기억된 기기" card (9.10.2 A, D3, D5; 1.26). Not for admin accounts; hidden while the switch is off.
// Rows: device name, remembered on, last day (server expiry), "이 기기"; [해제] per row; [모든 기기에서 로그아웃].
import { useEffect, useState } from "react";
import { ApiError, call } from "../../lib/api";
import { useSession } from "../../lib/session";
import { endText, koDate, lastDayOfExpiry } from "../../lib/remember/dates";
import { logoutWithNotice, refusalGate, releaseFromCard, rememberHooks } from "../../lib/remember/device";
import { runOwnEndAll } from "../../lib/remember/endAll";
import { REFUSAL_CODES, RM } from "../../lib/remember/messages";
import { dropUid, readRecords, updateRecords } from "../../lib/remember/records";
import { withAuthLock } from "../../lib/remember/authSync";
import { pacificDate } from "@shared/time";
import { Button, Notice, Spinner } from "../../ui";
import { ErrorLine, Modal } from "./components";
import { messageOf } from "./flows";

interface Device {
  deviceId: string;
  label: string | null;
  createdAt: number | null;
  expiresAt: number | null;
  lastDay: string | null;
  authTimeKey: number;
  current: boolean;
}

const isRefusal = (e: unknown) => e instanceof ApiError && REFUSAL_CODES.has(e.reason);

export function RememberedDevicesCard() {
  const { account, rememberSwitch, sessionUntil, rememberCtx } = useSession();
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [allBusy, setAllBusy] = useState(false);
  const [allMsg, setAllMsg] = useState<{ text: string; retry: boolean } | null>(null);
  const hidden = !account || account.accountType === "admin" || rememberSwitch === "off";

  async function load() {
    setErr(null);
    try {
      const r = await call<{ devices: Device[]; sessionUntil: number | null }>("listRememberedDevices", {});
      setDevices(r.devices);
    } catch (e) {
      if (isRefusal(e)) {
        const ctx = rememberCtx();
        if (ctx) rememberHooks.onRefusal(e as ApiError, ctx);
        return;
      }
      setErr(messageOf(e));
    }
  }
  useEffect(() => {
    if (!hidden) void load();
  }, [hidden, account?.accountId]);

  if (hidden) return null;
  const localIds = new Set(Object.values(readRecords()).filter((r) => r.state === "active" && r.uid === rememberCtx()?.uid).map((r) => r.deviceId));
  const soon = sessionUntil != null && sessionUntil - Date.now() < 7 * 86_400_000;

  async function release(d: Device) {
    const ctx = rememberCtx();
    if (!ctx) return;
    setBusyId(d.deviceId);
    setInfo(null);
    setErr(null);
    try {
      const r = await releaseFromCard(ctx, d.deviceId);
      if (r === "checking") setInfo(RM.releaseChecking);
      if (r !== "logout") await load();
    } catch (e) {
      if (isRefusal(e)) rememberHooks.onRefusal(e as ApiError, ctx);
      else setErr(messageOf(e));
    } finally {
      setBusyId(null);
    }
  }

  async function endAll(fresh: boolean) {
    const ctx = rememberCtx();
    if (!ctx) return;
    setAllBusy(true);
    setAllMsg(null);
    refusalGate.until = Date.now() + 120_000;
    try {
      const r = await runOwnEndAll(ctx.uid, fresh, () => setAllMsg({ text: RM.allChecking, retry: false }), isRefusal);
      switch (r.kind) {
        case "done":
          await withAuthLock(() => updateRecords((all) => dropUid(all, ctx.uid)));
          setConfirm(false);
          await logoutWithNotice(ctx, RM.allDone);
          return;
        case "released_unconfirmed":
          await withAuthLock(() => updateRecords((all) => dropUid(all, ctx.uid)));
          setConfirm(false);
          await logoutWithNotice(ctx, RM.allReleasedUnconfirmed);
          return;
        case "refused":
          setConfirm(false);
          rememberHooks.onRefusal(r.error, ctx);
          return;
        case "final_unknown":
          setAllMsg({ text: RM.allFinalUnknown, retry: false });
          await load();
          return;
        case "unknown":
          setAllMsg({ text: RM.allChecking, retry: true });
          return;
        default:
          setAllMsg({ text: RM.allFailed, retry: true });
      }
    } finally {
      refusalGate.until = 0;
      setAllBusy(false);
    }
  }

  return (
    <div className="card remember-card">
      <h2 className="acct-card-title">기억된 기기</h2>
      {soon && sessionUntil != null && <Notice tone="warn">{RM.sevenDaysLeft} ({endText(sessionUntil)}까지)</Notice>}
      {devices === null && !err && <p><Spinner /> 불러오는 중…</p>}
      {devices && devices.length === 0 && <p className="muted">기억된 기기가 없습니다.</p>}
      {devices?.map((d) => (
        <div key={d.deviceId} className="remember-row">
          <div>
            <strong>{d.label ?? "이름 없는 기기"}</strong>
            {(localIds.has(d.deviceId) || d.current) && <span className="badge ok" style={{ marginLeft: "0.4rem" }}>이 기기</span>}
            <div className="muted">
              기억한 날 {d.createdAt ? koDate(pacificDate(new Date(d.createdAt))) : "-"} · 마지막 날 {d.expiresAt ? koDate(lastDayOfExpiry(d.expiresAt)) : d.lastDay ? koDate(d.lastDay) : "-"}
            </div>
          </div>
          <Button onClick={() => void release(d)} busy={busyId === d.deviceId} disabled={!!busyId} aria-label={`${d.label ?? "기기"} 해제`}>
            해제
          </Button>
        </div>
      ))}
      {info && <Notice tone="info" live>{info}</Notice>}
      <ErrorLine msg={err} />
      <p className="muted">{RM.lostPhone}</p>
      <p className="muted">{RM.iphone}</p>
      <p className="muted">마지막 날을 바꾸려면 [해제]한 뒤 다시 로그인하세요.</p>
      <Button variant="secondary" onClick={() => { setAllMsg(null); setConfirm(true); }}>모든 기기에서 로그아웃</Button>
      {confirm && (
        <Modal title="모든 기기에서 로그아웃" onClose={allBusy ? undefined : () => setConfirm(false)} busy={allBusy} destructive>
          <p>이 로그인 계정의 모든 기기(기억하지 않은 기기 포함)에서 로그아웃합니다. {RM.allConfirm}</p>
          {allMsg && <Notice tone={allMsg.text === RM.allChecking ? "info" : "error"} live loading={allBusy && allMsg.text === RM.allChecking}>{allMsg.text}</Notice>}
          <div className="row">
            <Button onClick={() => setConfirm(false)} disabled={allBusy}>취소</Button>
            {/* G: a final answer or a failure starts a NEW request; an unknown result resends the same id. */}
            <Button variant="danger-solid" busy={allBusy} onClick={() => void endAll(!!allMsg && allMsg.text !== RM.allChecking)}>
              {allMsg?.retry ? "다시 시도" : "로그아웃"}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}
