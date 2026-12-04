// Firebase web SDK init. Config values are public identifiers (design.md 17.6), not secrets.
import type { FirebaseApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "firebase/app-check";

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
export const firebaseConfig = configs[projectId] ?? (projectId.startsWith("demo-") ? demoConfig(projectId) : configs["epc-claims-dev"]);

const env = import.meta.env;
const emulatorPort = (v: string | undefined, fallback: number) => Number(v) || fallback;
export const emulators = env.VITE_USE_EMULATORS === "true" ? {
  host: env.VITE_EMU_HOST || "127.0.0.1",
  authPort: emulatorPort(env.VITE_EMU_AUTH_PORT, 9099),
  functionsPort: emulatorPort(env.VITE_EMU_FUNCTIONS_PORT, 5001),
  firestorePort: emulatorPort(env.VITE_EMU_FIRESTORE_PORT, 8080),
  storagePort: emulatorPort(env.VITE_EMU_STORAGE_PORT, 9199),
} : null;

const siteKey = import.meta.env.VITE_RECAPTCHA_SITE_KEY;
const checkedApps = new WeakSet<FirebaseApp>();

export function ensureAppCheck(app: FirebaseApp) {
  if (!siteKey || checkedApps.has(app)) return;
  if (import.meta.env.VITE_APPCHECK_DEBUG === "true") {
    (self as unknown as { FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean }).FIREBASE_APPCHECK_DEBUG_TOKEN = true;
  }
  initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(siteKey), isTokenAutoRefreshEnabled: true });
  checkedApps.add(app);
}
