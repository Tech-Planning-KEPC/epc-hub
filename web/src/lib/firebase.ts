import { initializeApp } from "firebase/app";
import {
  browserLocalPersistence, browserPopupRedirectResolver, browserSessionPersistence, connectAuthEmulator,
  indexedDBLocalPersistence, initializeAuth, type Auth,
} from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, type Functions } from "firebase/functions";
import { REGION } from "@shared/constants";
import { emulators, ensureAppCheck, firebaseConfig } from "./firebaseConfig";

export { emulators };
export const app = initializeApp(firebaseConfig);

let auth: Auth | undefined;
let functions: Functions | undefined;

export function staffAuth() {
  if (auth) return auth;
  ensureAppCheck(app);
  // Keep the local persistence selected by staff login when another staff tab opens. Legacy IndexedDB sessions
  // can still be read by the SDK. Claimant routes never initialize the default app's Auth.
  auth = initializeAuth(app, {
    persistence: [browserLocalPersistence, indexedDBLocalPersistence, browserSessionPersistence],
    popupRedirectResolver: browserPopupRedirectResolver,
  });
  if (emulators) connectAuthEmulator(auth, `http://${emulators.host}:${emulators.authPort}`, { disableWarnings: true });
  return auth;
}

export function staffFunctions() {
  if (functions) return functions;
  staffAuth();
  functions = getFunctions(app, REGION);
  if (emulators) connectFunctionsEmulator(functions, emulators.host, emulators.functionsPort);
  return functions;
}
