// E2E position accounts (seeded by setup/seed-accounts.ts). Committee 2 / department 2.1 come from seed/account-codes.csv.
export const LOGIN_EMAIL_DOMAIN = "accounts.invalid";

/** Default (temporary) login id: tech-planning+{account code}@kepc.org (design 2.2). Login is by the full address. */
export const loginIdOf = (accountId: string) => `tech-planning+${accountId}@kepc.org`;

export interface E2EAccount {
  accountId: string;
  /** Login id typed on the login screen (full address, design 2.2). */
  loginId: string;
  uid: string;
  password: string;
  accountType: "dept" | "chair" | "finance";
  scopeCode: string | null;
  label: string;
  holderName: string;
  notifyEmail: string;
}

export const ACCOUNTS = {
  leader: {
    accountId: "sunday-worship",
    loginId: loginIdOf("sunday-worship"),
    uid: "e2e-uid-sunday-worship",
    password: "Leader-pass-2026!",
    accountType: "dept",
    scopeCode: "2.1",
    label: "sunday-worship",
    holderName: "김부장",
    notifyEmail: "leader@e2e.example.com",
  },
  chair: {
    accountId: "worship-chair",
    loginId: loginIdOf("worship-chair"),
    uid: "e2e-uid-worship-chair",
    password: "Chair-pass-2026!",
    accountType: "chair",
    scopeCode: "2",
    label: "worship-chair",
    holderName: "이위원장",
    notifyEmail: "chair@e2e.example.com",
  },
  /** Leader of 2.3 (미디어부): the delegation target in 10-account-ops (9.14.1). */
  media: {
    accountId: "media",
    loginId: loginIdOf("media"),
    uid: "e2e-uid-media",
    password: "Media-pass-2026!",
    accountType: "dept",
    scopeCode: "2.3",
    label: "media",
    holderName: "최미디어",
    notifyEmail: "media@e2e.example.com",
  },
  finance: {
    accountId: "finance",
    loginId: loginIdOf("finance"),
    uid: "e2e-uid-finance",
    password: "Finance-pass-2026!",
    accountType: "finance",
    scopeCode: null,
    label: "재정부",
    holderName: "박재정",
    notifyEmail: "finance@e2e.example.com",
  },
} satisfies Record<string, E2EAccount>;

export const COMMITTEE = { code: "2", deptCode: "2.1", itemCode: "2.101", itemCode2: "2.108" };
