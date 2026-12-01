// Create the E2E position accounts with linked logins directly through the Admin SDK (no registration flow):
// users/{id} active + authAccounts/{uid} active + an Auth user whose email is the internal login address,
// plus one verified notify email each. Idempotent. Run by scripts/e2e-emulators.sh with emulator env set.
import { createHash } from "node:crypto";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { ACCOUNTS, LOGIN_EMAIL_DOMAIN } from "../helpers/accounts.ts";

const project = process.env.GCLOUD_PROJECT!;
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error("emulator env missing");
initializeApp({ projectId: project });
const db = getFirestore();
const auth = getAuth();

for (const a of Object.values(ACCOUNTS)) {
  const email = `${a.uid}@${LOGIN_EMAIL_DOMAIN}`;
  try {
    await auth.getUser(a.uid);
    await auth.updateUser(a.uid, { email, password: a.password });
  } catch {
    await auth.createUser({ uid: a.uid, email, password: a.password });
  }
  await db.doc(`users/${a.accountId}`).set({
    accountId: a.accountId,
    authUid: a.uid,
    accountType: a.accountType,
    scopeCode: a.scopeCode,
    label: a.label,
    status: "active",
    registrationRequestNo: 1,
    credentialControl: null,
    holderRound: 1,
    holderName: a.holderName,
    holderPhone: "213-555-0100",
    openAssignments: 0,
    initialLoginUntil: null,
    initialLoginFailures: 0,
    createdBy: "e2e",
    // Login id (full address) + its loginIds/{sha256} reservation (design 2.2, 9.13).
    loginId: a.loginId,
    loginIdVersion: 1,
    loginIdKind: "temporary",
    registrationGrantNo: 1,
    currentInitialChallengeId: null,
    mailboxHandover: null,
    currentLoginEmailCheckId: null,
  });
  await db.doc(`loginIds/${createHash("sha256").update(a.loginId).digest("hex")}`).set({ accountId: a.accountId, loginId: a.loginId });
  await db.doc(`authAccounts/${a.uid}`).set({
    accountId: a.accountId,
    accountType: a.accountType,
    scopeCode: a.scopeCode,
    status: "active",
    createdFor: "e2e",
  });
  // Like a completed registration (credentialOps): the login mail is a verified notify entry (loginMail: true),
  // otherwise every login stops at 내 정보 with "새 로그인 메일을 확인해 주세요" (9.13), plus one personal address.
  const emails = await db.collection(`users/${a.accountId}/notifyEmails`).get();
  const have = new Set(emails.docs.map((d) => String(d.get("email"))));
  for (const [email, loginMail] of [[a.loginId, true], [a.notifyEmail, false]] as const) {
    if (have.has(email)) continue;
    await db.collection(`users/${a.accountId}/notifyEmails`).add({
      email,
      status: "verified",
      verifyCodeHash: null,
      verifyExpiresAt: null,
      verifyAttempts: 0,
      addedAt: new Date(),
      verifiedAt: new Date(),
      ...(loginMail ? { loginMail: true } : {}),
    });
  }
}
await db.doc("roles/finance").set({ activeAccounts: 1 }, { merge: true });
await db.doc("e2eMeta/ready").set({ at: new Date() });
console.log(`seeded ${Object.keys(ACCOUNTS).length} E2E accounts`);
