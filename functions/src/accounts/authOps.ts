// Thin wrapper around Firebase Auth admin calls used by this module. Kept as one object so tests can spy on
// individual calls (the Auth emulator cannot enroll TOTP second factors).
import { auth } from "../lib/firebase";
import { loginEmailFor } from "../lib/session";

export const authOps = {
  /** Create the login user for a credential attempt (9.11 step 2). Admin logins get emailVerified for TOTP (2-1). */
  async createLoginUser(uid: string, password: string, emailVerified: boolean): Promise<void> {
    await auth.createUser({ uid, email: loginEmailFor(uid), password, emailVerified, disabled: false });
  },

  /** Disable a login user and revoke its refresh tokens. Missing users are fine (already gone). */
  async disableLoginUser(uid: string): Promise<"disabled" | "missing"> {
    try {
      await auth.updateUser(uid, { disabled: true });
      await auth.revokeRefreshTokens(uid);
      return "disabled";
    } catch (e) {
      if ((e as { code?: string }).code === "auth/user-not-found") return "missing";
      throw e;
    }
  },

  async deleteLoginUser(uid: string): Promise<"deleted" | "missing"> {
    try {
      await auth.deleteUser(uid);
      return "deleted";
    } catch (e) {
      if ((e as { code?: string }).code === "auth/user-not-found") return "missing";
      throw e;
    }
  },

  async exists(uid: string): Promise<boolean> {
    try {
      await auth.getUser(uid);
      return true;
    } catch (e) {
      if ((e as { code?: string }).code === "auth/user-not-found") return false;
      throw e;
    }
  },

  /** 9.11 step 3 (admin): the user has an enrolled TOTP second factor (read with the Admin SDK). */
  async hasTotp(uid: string): Promise<boolean> {
    const u = await auth.getUser(uid);
    return (u.multiFactor?.enrolledFactors ?? []).some((f) => f.factorId === "totp");
  },
};
