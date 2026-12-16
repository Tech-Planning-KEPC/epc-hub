// 9.10.2 A/D6 (1.26): which dept leader accounts get the chair's [모든 기기 로그아웃] on the 부장 결재 위임 screen.
// Admins use the account row menu of 계정 관리 instead; the button is hidden while the remember switch is off (F)
// and disabled when the account has no linked login (expectAuthUid comes from getCommitteeDepartments).

export type EndTarget = { accountId: string; label: string; authUid: string | null };

interface DeptLike {
  name: string;
  leader: { accountId: string; status: string; authUid?: string | null } | null;
}

export function endSessionsTarget(d: DeptLike, o: { isChair: boolean; rememberSwitch: string | null | undefined }): EndTarget | null {
  if (!o.isChair || o.rememberSwitch === "off" || !d.leader || d.leader.status === "unregistered") return null;
  return { accountId: d.leader.accountId, label: `${d.name} 부장`, authUid: d.leader.authUid ?? null };
}
