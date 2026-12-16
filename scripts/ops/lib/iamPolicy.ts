// Pure IAM policy edits for the per-run deploy service account (design 9.10.2 F "배포 권한의 기한과 실행별 주체").
// Each role is its own binding with the same condition  request.time < timestamp("<fence + 18 min>"). Earlier
// bindings of the same member are removed first. Policies are written with version 3 and the read etag.

export interface Binding {
  role: string;
  members: string[];
  condition?: { title?: string; description?: string; expression: string };
}

export interface Policy {
  version?: number;
  etag?: string;
  bindings?: Binding[];
  [k: string]: unknown;
}

export const CONDITION_TITLE_PREFIX = "ops-deploy-run";
/** Per-run account id: deploy-<16 lowercase chars> made from the owner random. */
export const RUN_SA_PATTERN = /^deploy-[a-z0-9]{16}$/;

export function runServiceAccountId(owner: string): string {
  const s = owner.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (s.length < 16) throw new Error("owner random too short for a service account id");
  return `deploy-${s.slice(0, 16)}`;
}

export const saMember = (email: string) => `serviceAccount:${email}`;

export function expiryExpression(expiryMs: number): string {
  return `request.time < timestamp("${new Date(expiryMs).toISOString()}")`;
}

/** Parse the expiry of an expression written by expiryExpression; null for anything else. */
export function parseExpiry(expression: string | undefined): number | null {
  const m = /^request\.time < timestamp\("([^"]+)"\)$/.exec((expression ?? "").trim());
  if (!m) return null;
  const t = Date.parse(m[1]);
  return Number.isFinite(t) ? t : null;
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

/** Does `m` name this account, including the "deleted:serviceAccount:<email>?uid=<id>" form left after deletion? */
export function memberIsAccount(m: string, email: string): boolean {
  if (m === saMember(email)) return true;
  return m.startsWith(`deleted:serviceAccount:${email}?uid=`);
}

/** Is `m` a per-run deploy account (live or deleted) of this project? Returns its email or null. */
export function runAccountOfMember(m: string, project: string): string | null {
  const re = new RegExp(`^(?:deleted:)?serviceAccount:(deploy-[a-z0-9]{16})@${project.replace(/[-.]/g, "\\$&")}\\.iam\\.gserviceaccount\\.com(?:\\?uid=\\d+)?$`);
  const x = re.exec(m);
  return x ? `${x[1]}@${project}.iam.gserviceaccount.com` : null;
}

/** Remove every member matching `pred` from every binding; empty bindings are dropped. */
export function removeMembers(policy: Policy, pred: (m: string) => boolean): { policy: Policy; removed: string[] } {
  const pol = clone(policy);
  const removed: string[] = [];
  pol.bindings = (pol.bindings ?? [])
    .map((b) => {
      const keep = b.members.filter((m) => {
        if (pred(m)) {
          removed.push(`- ${b.role} ${m}${b.condition ? ` [${b.condition.title ?? "condition"}]` : ""}`);
          return false;
        }
        return true;
      });
      return { ...b, members: keep };
    })
    .filter((b) => b.members.length > 0);
  return { policy: pol, removed };
}

/**
 * Give `member` each role as its own conditional binding ending at `expiryMs`, after removing every earlier binding
 * of that member. Returns version 3 with the same etag (setIamPolicy fails on a concurrent change).
 */
export function applyRunGrant(policy: Policy, member: string, roles: string[], expiryMs: number, runLabel: string): Policy {
  const { policy: pol } = removeMembers(policy, (m) => m === member);
  pol.version = 3;
  const condition = {
    title: `${CONDITION_TITLE_PREFIX}-${runLabel}`.slice(0, 100),
    description: "per-run deploy grant (design 9.10.2 F)",
    expression: expiryExpression(expiryMs),
  };
  for (const role of [...new Set(roles)]) pol.bindings!.push({ role, members: [member], condition: { ...condition } });
  return pol;
}

/** Latest expiry among this member's conditional bindings (null if none or unparsable). */
export function memberGrantExpiry(policy: Policy, member: string): number | null {
  let best: number | null = null;
  for (const b of policy.bindings ?? []) {
    if (!b.members.includes(member)) continue;
    const e = parseExpiry(b.condition?.expression);
    if (e == null) return Number.POSITIVE_INFINITY; // unconditional or foreign condition: treat as never expiring
    best = Math.max(best ?? 0, e);
  }
  return best;
}
