// Small Firestore interface used by the ops scripts, plus a REST implementation (operator credentials) and the
// Firestore Value codec. Transactions return the COMMIT TIME, which the ops lock uses as the server clock (fence time).
// Timestamps are JS Date objects on both sides.

export interface WriteOpts {
  /** Dotted field paths set to the commit time (REQUEST_TIME transform). */
  serverTimeFields?: string[];
}

export interface FsTx {
  get(path: string): Promise<Record<string, any> | null>;
  /** Replace the whole document. */
  set(path: string, data: Record<string, any>, opts?: WriteOpts): void;
  /** Update listed top-level fields of an existing document; `deleteFields` are removed. */
  update(path: string, data: Record<string, any>, opts?: WriteOpts & { deleteFields?: string[] }): void;
  delete(path: string): void;
}

export interface FirestoreClient {
  readonly project: string;
  get(path: string): Promise<Record<string, any> | null>;
  runTransaction<T>(fn: (tx: FsTx) => Promise<T>): Promise<{ result: T; commitTime: number }>;
}

// ---------- Value codec ----------

export type FsValue = Record<string, any>;

export function encodeValue(v: unknown): FsValue {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === "string") return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  if (typeof v === "object") return { mapValue: { fields: encodeFields(v as Record<string, unknown>) } };
  throw new Error(`cannot encode ${typeof v}`);
}

export function encodeFields(o: Record<string, unknown>): Record<string, FsValue> {
  const out: Record<string, FsValue> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = encodeValue(v);
  return out;
}

export function decodeValue(v: FsValue): any {
  if ("nullValue" in v) return null;
  if ("booleanValue" in v) return v.booleanValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("stringValue" in v) return v.stringValue;
  if ("timestampValue" in v) return new Date(v.timestampValue);
  if ("arrayValue" in v) return (v.arrayValue.values ?? []).map(decodeValue);
  if ("mapValue" in v) return decodeFields(v.mapValue.fields ?? {});
  if ("referenceValue" in v) return v.referenceValue;
  if ("bytesValue" in v) return Buffer.from(v.bytesValue, "base64");
  if ("geoPointValue" in v) return v.geoPointValue;
  throw new Error(`cannot decode ${JSON.stringify(v).slice(0, 80)}`);
}

export function decodeFields(f: Record<string, FsValue>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(f)) out[k] = decodeValue(v);
  return out;
}

/** Field path segment quoting for update masks / transforms (backticks for non-simple names). */
export function fieldPath(dotted: string): string {
  return dotted
    .split(".")
    .map((s) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s) ? s : "`" + s.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`"))
    .join(".");
}

// ---------- REST implementation ----------

export type Api = (url: string, init?: { method?: string; body?: unknown; allow?: number[] }) => Promise<any>;

export class RestFirestore implements FirestoreClient {
  readonly project: string;
  private api: Api;
  private base: string;
  private docBase: string;

  constructor(project: string, api: Api) {
    this.project = project;
    this.api = api;
    this.base = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents`;
    this.docBase = `projects/${project}/databases/(default)/documents`;
  }

  private name(path: string) {
    if (!/^[^/]+\/[^/]+(\/[^/]+\/[^/]+)*$/.test(path)) throw new Error(`bad document path ${path}`);
    return `${this.docBase}/${path}`;
  }

  async get(path: string, transaction?: string) {
    const q = transaction ? `?transaction=${encodeURIComponent(transaction)}` : "";
    const r = await this.api(`${this.base}/${path}${q}`, { allow: [404] });
    if (r.__status === 404) return null;
    return decodeFields(r.fields ?? {});
  }

  async runTransaction<T>(fn: (tx: FsTx) => Promise<T>): Promise<{ result: T; commitTime: number }> {
    for (let attempt = 0; ; attempt++) {
      const { transaction } = await this.api(`${this.base}:beginTransaction`, { method: "POST", body: { options: { readWrite: {} } } });
      const writes: any[] = [];
      const self = this;
      const tx: FsTx = {
        get: (p) => self.get(p, transaction),
        set(p, data, opts) {
          assertNoValueForTransform(data, opts?.serverTimeFields);
          writes.push({ update: { name: self.name(p), fields: encodeFields(data) }, ...transforms(opts?.serverTimeFields) });
        },
        update(p, data, opts) {
          assertNoValueForTransform(data, opts?.serverTimeFields);
          const mask = [...Object.keys(data), ...(opts?.deleteFields ?? [])].map(fieldPath);
          writes.push({
            update: { name: self.name(p), fields: encodeFields(data) },
            updateMask: { fieldPaths: mask },
            currentDocument: { exists: true },
            ...transforms(opts?.serverTimeFields),
          });
        },
        delete(p) {
          writes.push({ delete: self.name(p) });
        },
      };
      let result: T;
      try {
        // fn runs again on every retry: callers capture their local "before" time inside fn (lockStore.ts), so the
        // clock skew check compares with the attempt that actually committed.
        result = await fn(tx);
      } catch (e) {
        await this.api(`${this.base}:rollback`, { method: "POST", body: { transaction } }).catch(() => undefined);
        throw e;
      }
      const r = await this.api(`${this.base}:commit`, { method: "POST", body: { writes, transaction }, allow: [409] });
      if (r.__status === 409) {
        if (attempt < 4) continue;
        throw new Error("Firestore transaction aborted repeatedly");
      }
      const commitTime = Date.parse(r.commitTime);
      if (!Number.isFinite(commitTime)) throw new Error("commit returned no commitTime");
      return { result, commitTime };
    }
  }
}

/**
 * A write must not set a field and also transform it: Firestore rejects a write whose update carries a value (even
 * null) for a field path that also has a REQUEST_TIME transform. Callers send such fields ONLY as transforms (see
 * lockStore.ts withoutPaths); this check fails fast instead of letting the commit be rejected mid-protocol.
 */
export function assertNoValueForTransform(data: Record<string, any>, fields?: string[]) {
  for (const f of fields ?? []) {
    let o: any = data;
    const parts = f.split(".");
    for (const k of parts.slice(0, -1)) o = o != null && typeof o === "object" ? o[k] : undefined;
    if (o != null && typeof o === "object" && parts[parts.length - 1] in o) throw new Error(`field ${f} is both written and set to the server time in one write`);
  }
}

function transforms(fields?: string[]) {
  if (!fields?.length) return {};
  return { updateTransforms: fields.map((f) => ({ fieldPath: fieldPath(f), setToServerValue: "REQUEST_TIME" })) };
}
