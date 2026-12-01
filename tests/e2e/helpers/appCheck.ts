// App Check in the E2E emulator suite. The emulator web build does not initialize App Check, but some callables
// enforce it always (checkOwnDuplicates: design 6.10, OWN_CHECK_OPTIONS.enforceAppCheck). The functions emulator
// runs with the debug feature skipTokenVerification, so it only DECODES the X-Firebase-AppCheck JWT. These helpers
// add an unsigned stand-in token to chosen callables (sent from the test runner via route.fetch, so the browser's
// CORS preflight is not involved). Emulator only; never meaningful against a deployed project.
import type { Page, Route } from "@playwright/test";

const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
export const FAKE_APP_CHECK_TOKEN = `${b64url({ alg: "none", typ: "JWT" })}.${b64url({
  sub: "1:000000000000:web:e2e",
  iss: "https://firebaseappcheck.googleapis.com/000000000000",
  aud: ["projects/demo-epc-e2e"],
  iat: now,
  exp: now + 86400,
})}.e2e`;

/** Add the stand-in App Check token to the given callables (by function name) on this page. */
export async function withEmulatorAppCheck(page: Page, fnNames: string[]) {
  for (const name of fnNames) {
    await page.route(`**/${name}`, async (route: Route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch({ headers: { ...route.request().headers(), "x-firebase-appcheck": FAKE_APP_CHECK_TOKEN } });
      await route.fulfill({ response });
    });
  }
}
