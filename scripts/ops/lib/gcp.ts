// The only module that talks to Google Cloud. Everything else takes a `Gcp` (and FirestoreClient) so it can run
// against the in-memory fakes in scripts/ops/test/fakes.ts. Operator calls use Application Default Credentials
// (`gcloud auth application-default login`); calls that must be made AS the per-run deploy account take an explicit
// bearer token from generateAccessToken.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { Api, FirestoreClient } from "./firestore.ts";
import { RestFirestore } from "./firestore.ts";
import type { CfFunction, LroOperation, RunRevision, RunService } from "./operations.ts";
import type { Policy } from "./iamPolicy.ts";

export interface AccessToken {
  token: string;
  expireTime: number;
}
export interface ServiceAccount {
  email: string;
  uniqueId: string;
  name?: string;
}
export interface RulesRelease {
  name: string;
  rulesetName: string;
  updateTime: string;
}

export interface Gcp {
  getRelease(project: string): Promise<RulesRelease>;
  getRulesetSource(rulesetName: string): Promise<string>;
  createRuleset(project: string, source: string, bearer: string): Promise<string>;
  patchRelease(project: string, rulesetName: string, bearer: string): Promise<RulesRelease>;

  getFunction(project: string, region: string, name: string): Promise<CfFunction | null>;
  listFunctionOperations(project: string, region: string): Promise<LroOperation[]>;
  getFunctionOperation(name: string): Promise<LroOperation>;

  getService(name: string): Promise<RunService>;
  getRevision(name: string): Promise<RunRevision>;
  listRunOperations(project: string, region: string): Promise<LroOperation[]>;

  downloadObject(bucket: string, object: string, generation?: string): Promise<Buffer>;

  getProjectNumber(project: string): Promise<string>;
  getProjectPolicy(project: string): Promise<Policy>;
  setProjectPolicy(project: string, policy: Policy): Promise<Policy>;
  getServiceAccountPolicy(project: string, email: string): Promise<Policy>;
  setServiceAccountPolicy(project: string, email: string, policy: Policy): Promise<Policy>;
  createServiceAccount(project: string, accountId: string, displayName: string): Promise<ServiceAccount>;
  getServiceAccount(project: string, emailOrUniqueId: string): Promise<ServiceAccount | null>;
  listServiceAccounts(project: string): Promise<ServiceAccount[]>;
  deleteServiceAccount(project: string, uniqueId: string): Promise<void>;
  /** IAM Credentials generateAccessToken by NUMERIC uniqueId (projects/-/serviceAccounts/<uniqueId>). */
  generateAccessToken(uniqueId: string, lifetimeSeconds: number): Promise<AccessToken>;
  testProjectPermissions(project: string, permissions: string[], bearer: string): Promise<string[]>;

  firestore(project: string): FirestoreClient;
  /** Email of the operator behind ADC (for the tokenCreator binding on the run account). */
  operatorEmail(): Promise<string>;
}

export class HttpError extends Error {
  status: number;
  constructor(msg: string, status: number) {
    super(msg);
    this.status = status;
  }
}

type Fetch = typeof fetch;

/** JSON REST caller. Non-2xx throws HttpError unless the status is in `allow`. Returns `__status`. */
export function makeApi(fetchImpl: Fetch, headers: () => Promise<Record<string, string>>): Api & ((u: string, i?: any) => Promise<any>) {
  return async (url: string, init: { method?: string; body?: unknown; allow?: number[]; bearer?: string } = {}) => {
    const h = await headers();
    if (init.bearer) h.Authorization = `Bearer ${init.bearer}`;
    if (init.bearer) delete h["x-goog-user-project"];
    const r = await fetchImpl(url, {
      method: init.method ?? "GET",
      headers: { ...h, "Content-Type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const t = await r.text();
    let d: any = {};
    if (t) {
      try {
        d = JSON.parse(t);
      } catch {
        d = { raw: t };
      }
    }
    if (!r.ok && !(init.allow ?? []).includes(r.status)) throw new HttpError(`${init.method ?? "GET"} ${url.split("?")[0]}: ${r.status} ${t.slice(0, 300)}`, r.status);
    d.__status = r.status;
    return d;
  };
}

async function paged(api: (u: string) => Promise<any>, url: string, key: string, max = 5000): Promise<any[]> {
  const out: any[] = [];
  let token = "";
  do {
    const sep = url.includes("?") ? "&" : "?";
    const r = await api(`${url}${sep}pageSize=500${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`);
    out.push(...(r[key] ?? []));
    token = r.nextPageToken ?? "";
  } while (token && out.length < max);
  return out;
}

const CF = "https://cloudfunctions.googleapis.com/v2";
const RUN = "https://run.googleapis.com/v2";
const RULES = "https://firebaserules.googleapis.com/v1";
const CRM = "https://cloudresourcemanager.googleapis.com/v1";
const IAM = "https://iam.googleapis.com/v1";

/** Real client. `quotaProject` goes into x-goog-user-project for operator (user ADC) calls. */
export function realGcp(root: string, quotaProject: string): Gcp {
  const require = createRequire(resolve(root, "functions", "package.json"));
  const { GoogleAuth } = require("google-auth-library");
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/userinfo.email"] });
  const operatorToken = async () => {
    const c = await auth.getClient();
    const t = await c.getAccessToken();
    if (!t?.token) throw new Error("no operator access token (run: gcloud auth application-default login)");
    return t.token as string;
  };
  const apiFor = (qp: string) => makeApi(fetch, async () => ({ Authorization: `Bearer ${await operatorToken()}`, "x-goog-user-project": qp }));
  const api = apiFor(quotaProject);

  const toSa = (s: any): ServiceAccount => ({ email: s.email, uniqueId: String(s.uniqueId), name: s.name });

  return {
    async getRelease(project) {
      const r = await api(`${RULES}/projects/${project}/releases/cloud.firestore`);
      return { name: r.name, rulesetName: r.rulesetName, updateTime: r.updateTime };
    },
    async getRulesetSource(rulesetName) {
      const r = await api(`${RULES}/${rulesetName}`);
      const files = r.source?.files ?? [];
      if (files.length !== 1) throw new Error(`${rulesetName} has ${files.length} source files (expected 1)`);
      return String(files[0].content ?? "");
    },
    async createRuleset(project, source, bearer) {
      const r = await api(`${RULES}/projects/${project}/rulesets`, { method: "POST", bearer, body: { source: { files: [{ name: "firestore.rules", content: source }] } } });
      return r.name;
    },
    async patchRelease(project, rulesetName, bearer) {
      const name = `projects/${project}/releases/cloud.firestore`;
      const r = await api(`${RULES}/${name}`, { method: "PATCH", bearer, body: { release: { name, rulesetName } } });
      return { name: r.name, rulesetName: r.rulesetName, updateTime: r.updateTime };
    },
    async getFunction(project, region, name) {
      const r = await api(`${CF}/projects/${project}/locations/${region}/functions/${name}`, { allow: [404] });
      return r.__status === 404 ? null : (r as CfFunction);
    },
    listFunctionOperations: (project, region) => paged(api, `${CF}/projects/${project}/locations/${region}/operations`, "operations"),
    getFunctionOperation: (name) => api(`${CF}/${name}`),
    getService: (name) => api(`${RUN}/${name}`),
    getRevision: (name) => api(`${RUN}/${name}`),
    listRunOperations: (project, region) => paged(api, `${RUN}/projects/${project}/locations/${region}/operations`, "operations"),
    async downloadObject(bucket, object, generation) {
      const g = generation ? `&generation=${encodeURIComponent(generation)}` : "";
      const r = await fetch(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}?alt=media${g}`, {
        headers: { Authorization: `Bearer ${await operatorToken()}`, "x-goog-user-project": quotaProject },
      });
      if (!r.ok) throw new HttpError(`download gs://${bucket}/${object}: ${r.status}`, r.status);
      return Buffer.from(await r.arrayBuffer());
    },
    async getProjectNumber(project) {
      return String((await api(`${CRM}/projects/${project}`)).projectNumber);
    },
    getProjectPolicy: (project) => api(`${CRM}/projects/${project}:getIamPolicy`, { method: "POST", body: { options: { requestedPolicyVersion: 3 } } }),
    setProjectPolicy: (project, policy) => api(`${CRM}/projects/${project}:setIamPolicy`, { method: "POST", body: { policy: strip(policy) } }),
    getServiceAccountPolicy: (project, email) => api(`${IAM}/projects/${project}/serviceAccounts/${email}:getIamPolicy?options.requestedPolicyVersion=3`, { method: "POST" }),
    setServiceAccountPolicy: (project, email, policy) => api(`${IAM}/projects/${project}/serviceAccounts/${email}:setIamPolicy`, { method: "POST", body: { policy: strip(policy) } }),
    async createServiceAccount(project, accountId, displayName) {
      return toSa(await api(`${IAM}/projects/${project}/serviceAccounts`, { method: "POST", body: { accountId, serviceAccount: { displayName } } }));
    },
    async getServiceAccount(project, id) {
      const r = await api(`${IAM}/projects/${project}/serviceAccounts/${id}`, { allow: [404] });
      return r.__status === 404 ? null : toSa(r);
    },
    async listServiceAccounts(project) {
      return (await paged(api, `${IAM}/projects/${project}/serviceAccounts`, "accounts")).map(toSa);
    },
    async deleteServiceAccount(project, uniqueId) {
      await api(`${IAM}/projects/${project}/serviceAccounts/${uniqueId}`, { method: "DELETE", allow: [404] });
    },
    async generateAccessToken(uniqueId, lifetimeSeconds) {
      if (!/^\d+$/.test(uniqueId)) throw new Error("generateAccessToken must use the numeric uniqueId");
      const r = await api(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${uniqueId}:generateAccessToken`, {
        method: "POST",
        body: { scope: ["https://www.googleapis.com/auth/cloud-platform"], lifetime: `${lifetimeSeconds}s` },
      });
      return { token: r.accessToken, expireTime: Date.parse(r.expireTime) };
    },
    async testProjectPermissions(project, permissions, bearer) {
      const r = await api(`${CRM}/projects/${project}:testIamPermissions`, { method: "POST", bearer, body: { permissions } });
      return r.permissions ?? [];
    },
    firestore: (project) => new RestFirestore(project, apiFor(project)),
    async operatorEmail() {
      if (process.env.OPERATOR_EMAIL) return process.env.OPERATOR_EMAIL;
      const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(await operatorToken())}`);
      const d: any = await r.json().catch(() => ({}));
      if (!d.email) throw new Error("cannot tell the operator email from ADC; set OPERATOR_EMAIL");
      return d.email;
    },
  };
}

function strip(p: Policy): Policy {
  const { __status, ...rest } = p as any;
  return rest;
}
