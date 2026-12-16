// In-memory fakes for the ops tooling tests. Nothing here talks to a network.
import { crc32, deflateRawSync } from "node:zlib";
import { assertNoValueForTransform, type FirestoreClient, type FsTx, type WriteOpts } from "../lib/firestore.ts";
import type { AccessToken, Gcp, RulesRelease, ServiceAccount } from "../lib/gcp.ts";
import { HttpError } from "../lib/gcp.ts";
import type { Policy } from "../lib/iamPolicy.ts";
import type { CfFunction, LroOperation, RunRevision, RunService } from "../lib/operations.ts";
import type { Clock } from "../lib/time.ts";

export const T0 = Date.parse("2026-12-15T00:00:00Z");

/** Manual clock: sleep() advances time instantly. `onSleep` hooks let a test act "while" the code waits. */
export class FakeClock implements Clock {
  t: number;
  slept = 0;
  onSleep: ((now: number) => void)[] = [];
  constructor(t = T0) {
    this.t = t;
  }
  now() {
    return this.t;
  }
  async sleep(ms: number) {
    this.t += Math.max(0, ms);
    this.slept += Math.max(0, ms);
    for (const h of this.onSleep) h(this.t);
  }
}

const clone = <T>(x: T): T => (x === undefined ? x : structuredClone(x));

function setPath(obj: Record<string, any>, dotted: string, v: unknown) {
  const parts = dotted.split(".");
  let o = obj;
  for (const p of parts.slice(0, -1)) {
    if (o[p] == null || typeof o[p] !== "object") o[p] = {};
    o = o[p];
  }
  o[parts[parts.length - 1]] = v;
}

/** Firestore with real transaction semantics for one process: commit time = clock + serverSkewMs. */
export class FakeFirestore implements FirestoreClient {
  readonly project: string;
  docs = new Map<string, Record<string, any>>();
  clock: FakeClock;
  serverSkewMs = 0;
  commits = 0;
  /** Runs right before a commit is applied (simulate another writer winning the race). */
  beforeCommit: ((fs: FakeFirestore) => void) | null = null;
  constructor(project: string, clock: FakeClock) {
    this.project = project;
    this.clock = clock;
  }
  async get(path: string) {
    return clone(this.docs.get(path) ?? null);
  }
  async runTransaction<T>(fn: (tx: FsTx) => Promise<T>): Promise<{ result: T; commitTime: number }> {
    const writes: ((commit: number) => void)[] = [];
    const tx: FsTx = {
      get: async (p) => clone(this.docs.get(p) ?? null),
      set: (p, data, opts?: WriteOpts) => {
        assertNoValueForTransform(data, opts?.serverTimeFields); // as Firestore: never value + transform on one field
        writes.push((c) => {
          const d = clone(data);
          for (const f of opts?.serverTimeFields ?? []) setPath(d, f, new Date(c));
          this.docs.set(p, d);
        });
      },
      update: (p, data, opts) => {
        assertNoValueForTransform(data, opts?.serverTimeFields);
        writes.push((c) => {
          const cur = this.docs.get(p);
          if (!cur) throw new Error(`update of missing ${p}`);
          const d = { ...cur, ...clone(data) };
          for (const f of opts?.deleteFields ?? []) delete d[f];
          for (const f of opts?.serverTimeFields ?? []) setPath(d, f, new Date(c));
          this.docs.set(p, d);
        });
      },
      delete: (p) => writes.push(() => this.docs.delete(p)),
    };
    const result = await fn(tx);
    this.beforeCommit?.(this);
    const commitTime = this.clock.now() + this.serverSkewMs;
    for (const w of writes) w(commitTime);
    this.commits++;
    return { result, commitTime };
  }
}

// ---------- zip ----------

/** Build a zip (alternating stored / deflate entries) with the given mtime, to test metadata independence. */
export function makeZip(files: { path: string; content: string | Buffer }[], opts: { dosTime?: number; deflate?: boolean } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  files.forEach((f, i) => {
    const data = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content);
    const name = Buffer.from(f.path, "utf8");
    const method = opts.deflate ?? i % 2 === 1 ? 8 : 0;
    const comp = method === 8 ? deflateRawSync(data) : data;
    const crc = crc32(data) >>> 0;
    const time = opts.dosTime ?? 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(time, 10);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(time, 12);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + comp.length;
  });
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

export const BUNDLE_FILES = [
  { path: "package.json", content: '{"name":"functions"}' },
  { path: "lib/index.js", content: "exports.a = 1;" },
  { path: "lib/entrypoints.js", content: "exports.SESSION_JUDGMENT_VERSION = 1;" },
];

// ---------- GCP ----------

export interface FakeGcpOpts {
  project: string;
  region?: string;
  functions?: string[];
  rulesSource?: string;
  judgmentVersion?: number;
  bundle?: { path: string; content: string | Buffer }[];
}

/** One fake project: rules, functions on Cloud Run, IAM, service accounts, operations, buckets. */
export class FakeGcp implements Gcp {
  clock: FakeClock;
  project: string;
  region: string;
  fsByProject = new Map<string, FakeFirestore>();
  rulesets = new Map<string, string>();
  release: RulesRelease;
  fns = new Map<string, CfFunction>();
  services = new Map<string, RunService>();
  revisions = new Map<string, RunRevision>();
  cfOps: LroOperation[] = [];
  runOps: LroOperation[] = [];
  objects = new Map<string, Buffer>();
  projectPolicy: Policy = { version: 1, etag: "e0", bindings: [{ role: "roles/owner", members: ["user:operator@example.com"] }] };
  saPolicies = new Map<string, Policy>();
  accounts = new Map<string, ServiceAccount>();
  nextUid = 100000000000000000000n;
  seq = 0;
  judgmentVersion: number;
  bundle: { path: string; content: string | Buffer }[];
  calls: string[] = [];
  /** Hooks */
  patchReleaseLosesResponse = false;
  grantedPermissions: ((perms: string[]) => string[]) | null = null;
  onCall: ((name: string) => void) | null = null;

  constructor(clock: FakeClock, o: FakeGcpOpts) {
    this.clock = clock;
    this.project = o.project;
    this.region = o.region ?? "us-west1";
    this.judgmentVersion = o.judgmentVersion ?? 1;
    this.bundle = o.bundle ?? BUNDLE_FILES;
    const rs = this.addRuleset(o.rulesSource ?? "rules_version = '2';");
    this.release = { name: `projects/${o.project}/releases/cloud.firestore`, rulesetName: rs, updateTime: new Date(clock.now() - 86400000).toISOString() };
    for (const fn of o.functions ?? []) this.deployRevision(fn, { createTime: clock.now() - 86400000 });
  }

  private call(n: string) {
    this.calls.push(n);
    this.onCall?.(n);
  }

  addRuleset(src: string) {
    const name = `projects/${this.project}/rulesets/rs${++this.seq}`;
    this.rulesets.set(name, src);
    return name;
  }

  /** Simulate one function deploy: new bundle object, new revision with 100% traffic, function ACTIVE. */
  deployRevision(fn: string, o: { createTime?: number; bundle?: { path: string; content: string | Buffer }[]; version?: number; withOp?: boolean } = {}) {
    const created = o.createTime ?? this.clock.now();
    const svcName = `projects/${this.project}/locations/${this.region}/services/${fn.toLowerCase()}`;
    const rev = `${fn.toLowerCase()}-${String(++this.seq).padStart(5, "0")}`;
    const object = `${fn}/src-${this.seq}.zip`;
    this.objects.set(`gcf-v2-uploads/${object}#${this.seq}`, makeZip(o.bundle ?? this.bundle, { dosTime: this.seq }));
    this.revisions.set(`${svcName}/revisions/${rev}`, {
      name: `${svcName}/revisions/${rev}`,
      createTime: new Date(created).toISOString(),
      containers: [{ env: [{ name: "SESSION_JUDGMENT_VERSION", value: String(o.version ?? this.judgmentVersion) }] }],
    });
    this.services.set(svcName, { name: svcName, traffic: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST", percent: 100 }], trafficStatuses: [{ revision: rev, percent: 100 }] });
    const name = `projects/${this.project}/locations/${this.region}/functions/${fn}`;
    this.fns.set(fn, {
      name,
      state: "ACTIVE",
      buildConfig: { sourceProvenance: { resolvedStorageSource: { bucket: "gcf-v2-uploads", object, generation: String(this.seq) } } },
      serviceConfig: { service: svcName, revision: rev },
    });
    if (o.withOp) {
      this.cfOps.push({ name: `projects/${this.project}/locations/${this.region}/operations/op-${this.seq}`, done: true, metadata: { target: name, createTime: new Date(created).toISOString() } });
    }
    return rev;
  }

  // ----- Gcp -----
  async getRelease() {
    this.call("getRelease");
    return { ...this.release };
  }
  async getRulesetSource(name: string) {
    const s = this.rulesets.get(name);
    if (s == null) throw new HttpError(`no ruleset ${name}`, 404);
    return s;
  }
  async createRuleset(_p: string, source: string, bearer: string) {
    this.call("createRuleset");
    this.requireToken(bearer);
    return this.addRuleset(source);
  }
  async patchRelease(_p: string, rulesetName: string, bearer: string) {
    this.call("patchRelease");
    this.requireToken(bearer);
    this.release = { ...this.release, rulesetName, updateTime: new Date(this.clock.now()).toISOString() };
    if (this.patchReleaseLosesResponse) throw new Error("socket hang up");
    return { ...this.release };
  }
  async getFunction(_p: string, _r: string, name: string) {
    return clone(this.fns.get(name) ?? null);
  }
  async listFunctionOperations() {
    return clone(this.cfOps);
  }
  async getFunctionOperation(name: string) {
    const o = this.cfOps.find((x) => x.name === name);
    if (!o) throw new HttpError(`no op ${name}`, 404);
    return clone(o);
  }
  async getService(name: string) {
    const s = this.services.get(name);
    if (!s) throw new HttpError(`no service ${name}`, 404);
    return clone(s);
  }
  async getRevision(name: string) {
    const r = this.revisions.get(name);
    if (!r) throw new HttpError(`no revision ${name}`, 404);
    return clone(r);
  }
  async listRunOperations() {
    return clone(this.runOps);
  }
  async downloadObject(bucket: string, object: string, generation?: string) {
    const b = this.objects.get(`${bucket}/${object}#${generation ?? ""}`);
    if (!b) throw new HttpError("object gone", 404);
    return b;
  }
  async getProjectNumber() {
    return "123456789012";
  }
  async getProjectPolicy() {
    return clone(this.projectPolicy);
  }
  async setProjectPolicy(_p: string, policy: Policy) {
    this.call("setProjectPolicy");
    if (policy.etag !== this.projectPolicy.etag) throw new HttpError("etag", 409);
    this.projectPolicy = { ...clone(policy), etag: `e${++this.seq}` };
    return clone(this.projectPolicy);
  }
  async getServiceAccountPolicy(_p: string, email: string) {
    if (email.startsWith("deploy-") && ![...this.accounts.values()].some((a) => a.email === email)) throw new HttpError("no sa", 404);
    return clone(this.saPolicies.get(email) ?? { etag: "s0", bindings: [] });
  }
  async setServiceAccountPolicy(_p: string, email: string, policy: Policy) {
    this.call(`setSaPolicy:${email}`);
    this.saPolicies.set(email, { ...clone(policy), etag: `s${++this.seq}` });
    return clone(this.saPolicies.get(email)!);
  }
  async createServiceAccount(project: string, accountId: string) {
    this.call(`createSa:${accountId}`);
    const sa: ServiceAccount = { email: `${accountId}@${project}.iam.gserviceaccount.com`, uniqueId: String(this.nextUid++) };
    this.accounts.set(sa.uniqueId, sa);
    return { ...sa };
  }
  async getServiceAccount(_p: string, id: string) {
    const a = this.accounts.get(id) ?? [...this.accounts.values()].find((x) => x.email === id);
    return a ? { ...a } : null;
  }
  async listServiceAccounts() {
    return [...this.accounts.values()].map((a) => ({ ...a }));
  }
  async deleteServiceAccount(_p: string, uniqueId: string) {
    this.call(`deleteSa:${uniqueId}`);
    const a = this.accounts.get(uniqueId);
    if (!a) return;
    this.accounts.delete(uniqueId);
    // IAM keeps the bindings in the "deleted:" form.
    const rename = (p: Policy) => {
      for (const b of p.bindings ?? []) b.members = b.members.map((m) => (m === `serviceAccount:${a.email}` ? `deleted:serviceAccount:${a.email}?uid=${uniqueId}` : m));
    };
    rename(this.projectPolicy);
    for (const p of this.saPolicies.values()) rename(p);
    this.saPolicies.delete(a.email);
  }
  tokens = new Map<string, { uniqueId: string; expireTime: number }>();
  async generateAccessToken(uniqueId: string, lifetimeSeconds: number): Promise<AccessToken> {
    this.call(`token:${uniqueId}`);
    if (!/^\d+$/.test(uniqueId)) throw new Error("not numeric");
    if (!this.accounts.has(uniqueId)) throw new HttpError("sa gone", 404);
    const token = `tok-${++this.seq}`;
    const expireTime = this.clock.now() + lifetimeSeconds * 1000;
    this.tokens.set(token, { uniqueId, expireTime });
    return { token, expireTime };
  }
  private requireToken(bearer: string) {
    const t = this.tokens.get(bearer);
    if (!t || t.expireTime <= this.clock.now()) throw new HttpError("token expired or unknown", 401);
  }
  async testProjectPermissions(_p: string, permissions: string[], bearer: string) {
    this.requireToken(bearer);
    return this.grantedPermissions ? this.grantedPermissions(permissions) : permissions;
  }
  firestore(project: string) {
    let f = this.fsByProject.get(project);
    if (!f) {
      f = new FakeFirestore(project, this.clock);
      this.fsByProject.set(project, f);
    }
    return f;
  }
  async operatorEmail() {
    return "operator@example.com";
  }
}

/** Fake CLI: each deploy creates an operation and a new revision unless told otherwise. */
export class FakeCli {
  gcp: FakeGcp;
  deployed: string[] = [];
  exitCode = 0;
  /** Per call behaviour override. */
  behaviour: ((fn: string) => "deploy" | "none" | "running") | null = null;
  disposed = false;
  constructor(gcp: FakeGcp) {
    this.gcp = gcp;
  }
  async deployFunction(_project: string, fn: string) {
    this.deployed.push(fn);
    const b = this.behaviour?.(fn) ?? "deploy";
    this.gcp.clock.t += 60_000; // a deploy takes a minute
    if (b === "deploy") this.gcp.deployRevision(fn, { withOp: true });
    if (b === "running") {
      const name = `projects/${this.gcp.project}/locations/${this.gcp.region}/operations/op-run-${fn}`;
      this.gcp.cfOps.push({ name, done: false, metadata: { target: `projects/${this.gcp.project}/locations/${this.gcp.region}/functions/${fn}`, createTime: new Date(this.gcp.clock.now() - 30_000).toISOString() } });
    }
    return { code: this.exitCode, timedOut: false };
  }
  dispose() {
    this.disposed = true;
  }
}
