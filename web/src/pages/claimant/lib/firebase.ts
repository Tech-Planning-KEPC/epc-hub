// Identity and backend connections for claimant routes. The fixed app name keeps staff credentials out of these requests.
import { initializeApp } from "firebase/app";
import {
  browserSessionPersistence, connectAuthEmulator, initializeAuth, inMemoryPersistence,
  onAuthStateChanged, signInAnonymously,
} from "firebase/auth";
import { connectFunctionsEmulator, getFunctions } from "firebase/functions";
import { REGION } from "@shared/constants";
import { emulators, ensureAppCheck, firebaseConfig } from "../../../lib/firebaseConfig";

function createClaimantClient() {
  const app = initializeApp(firebaseConfig, "claimant");
  ensureAppCheck(app);
  const auth = initializeAuth(app, { persistence: [browserSessionPersistence, inMemoryPersistence] });
  if (emulators) connectAuthEmulator(auth, `http://${emulators.host}:${emulators.authPort}`, { disableWarnings: true });
  const functions = getFunctions(app, REGION);
  if (emulators) connectFunctionsEmulator(functions, emulators.host, emulators.functionsPort);
  return { app, auth, functions };
}

let client: ReturnType<typeof createClaimantClient> | undefined;
export const claimantClient = () => client ??= createClaimantClient();

let activeUid: string | undefined;
let preparing: Promise<string> | undefined;
let sessionLost = false;
let watchingAuth = false;
const listeners = new Set<() => void>();

export class ClaimantSessionChangedError extends Error {
  constructor() {
    super("claimant_session_changed");
  }
}

function markLost() {
  if (sessionLost) return;
  sessionLost = true;
  listeners.forEach((notify) => notify());
}

export function observeClaimantSessionLoss(notify: () => void) {
  listeners.add(notify);
  if (sessionLost) notify();
  return () => { listeners.delete(notify); };
}

export function retryClaimantSession() {
  activeUid = undefined;
  sessionLost = false;
}

export function requireCurrentClaimant(uid: string) {
  if (sessionLost || activeUid !== uid) throw new ClaimantSessionChangedError();
  const user = claimantClient().auth.currentUser;
  if (user?.uid !== uid || !user.isAnonymous) {
    markLost();
    throw new ClaimantSessionChangedError();
  }
}

export function ensureAnonymous(): Promise<string> {
  if (sessionLost) return Promise.reject(new ClaimantSessionChangedError());
  if (preparing) return preparing;
  const { auth } = claimantClient();
  if (!watchingAuth) {
    watchingAuth = true;
    onAuthStateChanged(auth, (user) => {
      if (activeUid && (user?.uid !== activeUid || !user.isAnonymous)) markLost();
    });
  }
  preparing = (async () => {
    await auth.authStateReady();
    if (activeUid) {
      requireCurrentClaimant(activeUid);
      return activeUid;
    }
    const user = auth.currentUser?.isAnonymous ? auth.currentUser : (await signInAnonymously(auth)).user;
    activeUid = user.uid;
    requireCurrentClaimant(user.uid);
    return user.uid;
  })().finally(() => { preparing = undefined; });
  return preparing;
}
