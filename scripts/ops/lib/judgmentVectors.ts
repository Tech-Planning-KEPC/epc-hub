// Live test vectors for scripts/verify-session-judgment (design 9.10.2 F 2, H). For each vector the script writes
// remember keys / end markers / the boundary into a test account's authAccounts doc, then asks BOTH the rules (a
// Firestore read with the token) and the server (a staff callable with the same token) and requires the same verdict.
// Written values are restored afterwards. Only the vectors that a fresh token can exercise live are here; the 30-day
// and 31st-day cases need a shifted clock and are covered by the rules / functions unit tests (H).

export type Verdict = "allow" | "deny";

export interface VectorFields {
  /** undefined = leave the field absent */
  rememberUntil?: Record<string, Date>;
  sessionsEndedAt?: Date;
}

export interface Vector {
  id: string;
  account: "staff" | "admin";
  setup: (authTime: number, nowMs: number) => VectorFields;
  expect: Verdict;
  /** acceptable server reason codes when denied */
  codes?: string[];
}

const H = 3600_000;

export const VECTORS: Vector[] = [
  { id: "staff_no_key_no_boundary", account: "staff", setup: () => ({}), expect: "allow" },
  { id: "staff_key_future", account: "staff", setup: (t, now) => ({ rememberUntil: { [String(t)]: new Date(now + H) } }), expect: "allow" },
  {
    id: "staff_key_end_marker",
    account: "staff",
    setup: (t, now) => ({ rememberUntil: { [String(t)]: new Date(now - 60_000) } }),
    expect: "deny",
    codes: ["session_released", "remember_expired"],
  },
  { id: "staff_other_second_key_only", account: "staff", setup: (t, now) => ({ rememberUntil: { [String(t - 1)]: new Date(now - 60_000) } }), expect: "allow" },
  { id: "staff_boundary_equal_denies", account: "staff", setup: (t) => ({ sessionsEndedAt: new Date(t * 1000 - 2000) }), expect: "deny", codes: ["session_released"] },
  { id: "staff_boundary_1ms_before_allows", account: "staff", setup: (t) => ({ sessionsEndedAt: new Date(t * 1000 - 2001) }), expect: "allow" },
  { id: "staff_boundary_within_margin_denies", account: "staff", setup: (t) => ({ sessionsEndedAt: new Date(t * 1000 - 1000) }), expect: "deny", codes: ["session_released"] },
  {
    id: "staff_boundary_beats_future_key",
    account: "staff",
    setup: (t, now) => ({ rememberUntil: { [String(t)]: new Date(now + H) }, sessionsEndedAt: new Date(t * 1000) }),
    expect: "deny",
    codes: ["session_released"],
  },
  { id: "admin_ignores_end_marker", account: "admin", setup: (t, now) => ({ rememberUntil: { [String(t)]: new Date(now - 60_000) } }), expect: "allow" },
  { id: "admin_boundary_denies", account: "admin", setup: (t) => ({ sessionsEndedAt: new Date(t * 1000 - 2000) }), expect: "deny", codes: ["session_released"] },
];

export interface TestAccount {
  label: string;
  uid: string;
  accountId: string;
  accountType: "staff" | "admin";
  password: string;
  loginEmail?: string;
}

export interface Probes {
  signIn(a: TestAccount): Promise<{ idToken: string; authTime: number } | { skipped: string }>;
  snapshot(uid: string): Promise<VectorFields>;
  apply(uid: string, f: VectorFields): Promise<void>;
  probeRules(idToken: string, a: TestAccount): Promise<Verdict>;
  probeServer(idToken: string): Promise<{ verdict: Verdict; code?: string }>;
  now(): number;
}

export interface VectorResult {
  id: string;
  rules?: Verdict;
  server?: Verdict;
  code?: string;
  ok: boolean;
  note?: string;
}

/** Judge one vector's observations. */
export function judgeVector(v: Vector, rules: Verdict, server: Verdict, code?: string): { ok: boolean; note?: string } {
  if (rules !== server) return { ok: false, note: `rules ${rules} but server ${server}` };
  if (rules !== v.expect) return { ok: false, note: `expected ${v.expect}, both said ${rules}` };
  if (v.expect === "deny" && v.codes && !(code && v.codes.includes(code))) return { ok: false, note: `server code ${code ?? "(none)"} not in ${v.codes.join("/")}` };
  return { ok: true };
}

export async function runVectors(p: Probes, accounts: TestAccount[], vectors: Vector[] = VECTORS): Promise<{ results: VectorResult[]; ok: boolean }> {
  const results: VectorResult[] = [];
  for (const kind of ["staff", "admin"] as const) {
    const vs = vectors.filter((v) => v.account === kind);
    if (!vs.length) continue;
    const acct = accounts.find((a) => a.accountType === kind);
    if (!acct) {
      for (const v of vs) results.push({ id: v.id, ok: kind === "admin", note: `no ${kind} test account${kind === "admin" ? " (admin vectors skipped)" : ""}` });
      continue;
    }
    const s = await p.signIn(acct);
    if ("skipped" in s) {
      for (const v of vs) results.push({ id: v.id, ok: kind === "admin", note: s.skipped });
      continue;
    }
    const original = await p.snapshot(acct.uid);
    try {
      for (const v of vs) {
        await p.apply(acct.uid, v.setup(s.authTime, p.now()));
        const rules = await p.probeRules(s.idToken, acct);
        const server = await p.probeServer(s.idToken);
        const j = judgeVector(v, rules, server.verdict, server.code);
        results.push({ id: v.id, rules, server: server.verdict, code: server.code, ...j });
      }
    } finally {
      await p.apply(acct.uid, original);
    }
  }
  return { results, ok: results.every((r) => r.ok) };
}

export function parseAccountsFile(json: unknown): TestAccount[] {
  if (!Array.isArray(json)) throw new Error("accounts file must be a JSON array");
  return json.map((a: any, i) => {
    if (!a || typeof a.uid !== "string" || typeof a.accountId !== "string" || typeof a.password !== "string") throw new Error(`accounts[${i}] needs uid, accountId, password`);
    if (a.accountType !== "staff" && a.accountType !== "admin") throw new Error(`accounts[${i}].accountType must be staff or admin`);
    return { label: String(a.label ?? a.accountId), uid: a.uid, accountId: a.accountId, accountType: a.accountType, password: a.password, loginEmail: a.loginEmail };
  });
}

/** auth_time from an ID token (no signature check: the token came straight from Identity Toolkit). */
export function authTimeOf(idToken: string): number {
  const payload = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
  if (!Number.isInteger(payload.auth_time)) throw new Error("token has no integer auth_time");
  return payload.auth_time;
}
