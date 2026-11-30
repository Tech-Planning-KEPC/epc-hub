// Anonymous claimant session (design.md 10.3). A staff login in the same browser is not a claimant session.
import { signInAnonymously } from "firebase/auth";
import { auth } from "../../../lib/firebase";

export class StaffSessionError extends Error {}

export async function ensureAnonymous(): Promise<string> {
  await auth.authStateReady();
  const u = auth.currentUser;
  if (u?.isAnonymous) return u.uid;
  if (u && !u.isAnonymous) throw new StaffSessionError("staff_session");
  const cred = await signInAnonymously(auth);
  return cred.user.uid;
}
