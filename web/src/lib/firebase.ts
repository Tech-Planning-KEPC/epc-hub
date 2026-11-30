// Firebase web SDK init. Config values are public identifiers (design.md 17.6), not secrets.
import { initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth } from "firebase/auth";
import { connectFirestoreEmulator, getFirestore } from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions } from "firebase/functions";
import { connectStorageEmulator, getStorage } from "firebase/storage";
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
export const firestore = getFirestore(app);
export const functions = getFunctions(app, REGION);
export const storage = getStorage(app);

if (import.meta.env.VITE_USE_EMULATORS === "true") {
  const env = import.meta.env;
  const host = env.VITE_EMU_HOST || "127.0.0.1";
  const port = (v: string | undefined, d: number) => Number(v) || d;
  connectAuthEmulator(auth, `http://${host}:${port(env.VITE_EMU_AUTH_PORT, 9099)}`, { disableWarnings: true });
  connectFirestoreEmulator(firestore, host, port(env.VITE_EMU_FIRESTORE_PORT, 8080));
  connectFunctionsEmulator(functions, host, port(env.VITE_EMU_FUNCTIONS_PORT, 5001));
  connectStorageEmulator(storage, host, port(env.VITE_EMU_STORAGE_PORT, 9199));
}
