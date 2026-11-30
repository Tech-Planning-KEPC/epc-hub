// HMAC-signed tokens (design.md 10.3, 9.2, 9.5, 9.7). Not stored server-side; verified by signature.
// Key material comes from the LINK_SIGNING_KEY secret. Format: base64url(payload).base64url(hmac).
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { defineSecret } from "firebase-functions/params";

export const LINK_SIGNING_KEY = defineSecret("LINK_SIGNING_KEY");

/** Current key id. Rotation: new key id signs; old ids are kept in LINK_SIGNING_KEY as JSON {kid: key} for verify. */
const CURRENT_KID = "k1";

function keys(): Record<string, string> {
  const raw = process.env.LINK_SIGNING_KEY ?? LINK_SIGNING_KEY.value();
  if (!raw) throw new Error("LINK_SIGNING_KEY missing");
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  return { [CURRENT_KID]: trimmed };
}

const b64u = (b: Buffer) => b.toString("base64url");

export type ClaimLinkPurpose = "view" | "edit" | "cancel" | "deposit";

export interface TokenPayload {
  p: string; // purpose
  exp: number; // epoch seconds
  kid?: string;
  [k: string]: unknown;
}

export function signToken(payload: Omit<TokenPayload, "kid">): string {
  const ks = keys();
  const kid = ks[CURRENT_KID] ? CURRENT_KID : Object.keys(ks)[0];
  const body = b64u(Buffer.from(JSON.stringify({ ...payload, kid })));
  const mac = createHmac("sha256", ks[kid]).update(body).digest();
  return `${body}.${b64u(mac)}`;
}

/** Returns the payload if signature valid, purpose matches, and not expired. Otherwise null. */
export function verifyToken<T extends TokenPayload = TokenPayload>(token: string, purpose: string): T | null {
  if (typeof token !== "string" || token.length > 4096) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  let payload: T;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const key = keys()[payload.kid ?? CURRENT_KID];
  if (!key) return null;
  const expected = createHmac("sha256", key).update(body).digest();
  const got = Buffer.from(sig, "base64url");
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  if (payload.p !== purpose) return null;
  if (typeof payload.exp !== "number" || Date.now() / 1000 >= payload.exp) return null;
  return payload;
}

/** Keyed hash for codes and secrets stored at rest (email codes, device secrets, one-time link ids). */
export function hmacHex(...parts: string[]): string {
  const ks = keys();
  return createHmac("sha256", ks[CURRENT_KID] ?? Object.values(ks)[0]).update(parts.join("\u0000")).digest("hex");
}

export const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export const randomId = (bytes = 16) => randomBytes(bytes).toString("base64url");

export function randomDigits(n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += randomInt(10).toString();
  return s;
}

export const expIn = (days: number) => Math.floor(Date.now() / 1000) + Math.round(days * 86400);
