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
export const app = initializeApp(configs[projectId] ?? configs["epc-claims-dev"]);
export const auth = getAuth(app);
export const firestore = getFirestore(app);
export const functions = getFunctions(app, REGION);
export const storage = getStorage(app);

if (import.meta.env.VITE_USE_EMULATORS === "true") {
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(firestore, "127.0.0.1", 8080);
  connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  connectStorageEmulator(storage, "127.0.0.1", 9199);
}
