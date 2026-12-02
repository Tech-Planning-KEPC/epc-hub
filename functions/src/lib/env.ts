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
