// Firebase web SDK init. Config values are public identifiers (design.md 17.6), not secrets.
import { initializeApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "firebase/app-check";
import { connectAuthEmulator, getAuth } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions } from "firebase/functions";
import { REGION } from "@shared/constants";

const configs: Record<string, object> = {
  "epc-claims-dev": {
    apiKey: "AIzaSyAWGBpN7QYyt_sS8jOGTl9soxXRerys1AI",
    authDomain: "epc-claims-dev.firebaseapp.com",
    projectId: "epc-claims-dev",
    storageBucket: "epc-claims-dev.firebasestorage.app",
    messagingSenderId: "244541003317",
    appId: "1:244541003317:web:1cd8e4910fca187138c37c",
  },
};

const projectId = import.meta.env.VITE_FIREBASE_PROJECT ?? "epc-claims-dev";
// demo-* projects exist only in the emulators (no real config needed).
const demoConfig = (id: string) => ({ apiKey: "demo-api-key", authDomain: `${id}.firebaseapp.com`, projectId: id, storageBucket: `${id}.appspot.com`, appId: "demo-app" });
export const app = initializeApp(configs[projectId] ?? (projectId.startsWith("demo-") ? demoConfig(projectId) : configs["epc-claims-dev"]));
export const auth = getAuth(app);
export const functions = getFunctions(app, REGION);

const env = import.meta.env;
const emulatorPort = (v: string | undefined, fallback: number) => Number(v) || fallback;
export const emulators = env.VITE_USE_EMULATORS === "true" ? {
  host: env.VITE_EMU_HOST || "127.0.0.1",
  authPort: emulatorPort(env.VITE_EMU_AUTH_PORT, 9099),
  functionsPort: emulatorPort(env.VITE_EMU_FUNCTIONS_PORT, 5001),
  firestorePort: emulatorPort(env.VITE_EMU_FIRESTORE_PORT, 8080),
  storagePort: emulatorPort(env.VITE_EMU_STORAGE_PORT, 9199),
} : null;

if (emulators) {
  connectAuthEmulator(auth, `http://${emulators.host}:${emulators.authPort}`, { disableWarnings: true });
  connectFunctionsEmulator(functions, emulators.host, emulators.functionsPort);
}

/**
 * App Check (design 10.3): reCAPTCHA Enterprise. Monitor mode first, then enforcement on the server
 * (APP_CHECK_ENFORCE). Without a site key (emulators, local dev) App Check is not initialized.
 * In the emulators a debug token can be used by setting VITE_APPCHECK_DEBUG=true.
 */
const siteKey = import.meta.env.VITE_RECAPTCHA_SITE_KEY;
if (siteKey) {
  if (import.meta.env.VITE_APPCHECK_DEBUG === "true") {
    (self as unknown as { FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean }).FIREBASE_APPCHECK_DEBUG_TOKEN = true;
  }
  initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(siteKey), isTokenAutoRefreshEnabled: true });
}
