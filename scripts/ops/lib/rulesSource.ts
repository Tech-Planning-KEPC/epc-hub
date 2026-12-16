// Firestore rules source helpers shared by deploy.sh, verify-session-judgment and verify-live-judgment
// (design 9.10.1 B dev admin-TOTP exception, 9.10.2 F "규칙" and "되돌리기 하한").
import { createHash } from "node:crypto";

/** The only place in firestore.rules where deploy.sh may insert the dev exception. */
export const DEV_MARKER = "/*DEV_ADMIN_MFA_OFF*/";
export const DEV_EXCEPTION = "|| acct().get('mfa', '') == 'off'";
/** The floor marker: rules that judge sessions call sessionAlive(. */
export const RULES_FLOOR_TOKEN = "sessionAlive(";

export const sha256Text = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** Production source must carry the marker exactly once and must not already contain the dev exception. */
export function checkProdRulesSource(src: string): string[] {
  const errs: string[] = [];
  const n = src.split(DEV_MARKER).length - 1;
  if (n !== 1) errs.push(`firestore.rules must contain the ${DEV_MARKER} marker exactly once (found ${n})`);
  if (src.includes("acct().get('mfa'")) errs.push("firestore.rules must not contain the dev exception");
  if (!src.includes(RULES_FLOOR_TOKEN)) errs.push(`firestore.rules lacks ${RULES_FLOOR_TOKEN} (below the rollback floor, 9.10.2 F)`);
  return errs;
}

/** deploy.sh's fixed transform: replace the single marker with the dev exception. */
export function devRulesTransform(src: string): string {
  if (src.split(DEV_MARKER).length !== 2) throw new Error("marker must appear exactly once");
  return src.replace(DEV_MARKER, DEV_EXCEPTION);
}

/**
 * Is the source active in the dev project the production source of this commit, or that source after the fixed dev
 * transform? Returns which, or null.
 */
export function classifyDevRules(devSrcSha: string, prodSrc: string): "prod" | "dev_transform" | null {
  if (devSrcSha === sha256Text(prodSrc)) return "prod";
  try {
    if (devSrcSha === sha256Text(devRulesTransform(prodSrc))) return "dev_transform";
  } catch {
    /* no marker: cannot be the transform */
  }
  return null;
}
