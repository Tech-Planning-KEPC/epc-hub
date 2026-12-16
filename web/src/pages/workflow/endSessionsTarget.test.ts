import { describe, expect, it } from "vitest";
import { endSessionsTarget } from "./endSessionsTarget";

const dept = (leader: { accountId: string; status: string; authUid?: string | null } | null) => ({ name: "훈련지원부", leader });

describe("chair [모든 기기 로그아웃] target (9.10.2 A/D6)", () => {
  it("a chair gets the leader account with the uid from getCommitteeDepartments", () => {
    expect(endSessionsTarget(dept({ accountId: "training", status: "active", authUid: "uid-1" }), { isChair: true, rememberSwitch: "on" }))
      .toEqual({ accountId: "training", label: "훈련지원부 부장", authUid: "uid-1" });
    expect(endSessionsTarget(dept({ accountId: "training", status: "active", authUid: "uid-1" }), { isChair: true, rememberSwitch: "paused" }))
      ?.toMatchObject({ authUid: "uid-1" });
  });

  it("no linked login: shown with a null uid (the button is disabled)", () => {
    expect(endSessionsTarget(dept({ accountId: "training", status: "suspended", authUid: null }), { isChair: true, rememberSwitch: "on" })?.authUid).toBeNull();
    expect(endSessionsTarget(dept({ accountId: "training", status: "active" }), { isChair: true, rememberSwitch: "on" })?.authUid).toBeNull();
  });

  it("hidden for admins (they use 계정 관리), with the switch off, without a leader, and for unregistered leaders", () => {
    const d = dept({ accountId: "training", status: "active", authUid: "uid-1" });
    expect(endSessionsTarget(d, { isChair: false, rememberSwitch: "on" })).toBeNull();
    expect(endSessionsTarget(d, { isChair: true, rememberSwitch: "off" })).toBeNull();
    expect(endSessionsTarget(dept(null), { isChair: true, rememberSwitch: "on" })).toBeNull();
    expect(endSessionsTarget(dept({ accountId: "x", status: "unregistered", authUid: null }), { isChair: true, rememberSwitch: "on" })).toBeNull();
  });
});
