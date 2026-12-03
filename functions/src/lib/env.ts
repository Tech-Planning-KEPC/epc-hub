// Environment checks for dev-only switches (design 9.10.1 B, 9.13). A dev switch applies only when the function
// runs in a project on this exact list AND its deploy setting is on; a missing or unlisted id counts as production.
export const DEV_PROJECT_IDS: readonly string[] = ["epc-claims-dev"];

export const currentProjectId = () => process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? "";

export function isDevProject(projectId = currentProjectId()): boolean {
  return DEV_PROJECT_IDS.includes(projectId);
}

/** ADMIN_TOTP=off in a listed dev project: admins sign in without a TOTP second factor (9.10.1 B, Q47). */
export function adminTotpOff(): boolean {
  return process.env.ADMIN_TOTP === "off" && isDevProject();
}

/**
 * PASSWORD_FORCE_CHANGE=off in a listed dev project (design 9.14.2 개발 서버 예외, 9.14.10 A): a login made with an
 * admin-set password (`mustChange`) is NOT forced to change it, has no 7-day expiry, and needs no holder confirmation.
 * Ignored in production and in any unlisted project (same rule as ADMIN_TOTP).
 */
export function passwordForceChangeOff(): boolean {
  return process.env.PASSWORD_FORCE_CHANGE === "off" && isDevProject();
}
