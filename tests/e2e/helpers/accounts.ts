// E2E position accounts (seeded by setup/seed-accounts.ts). Committee 2 / department 2.1 come from seed/account-codes.csv.
export const LOGIN_EMAIL_DOMAIN = "accounts.invalid";

export interface E2EAccount {
  accountId: string;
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
    uid: "e2e-uid-worship-chair",
    password: "Chair-pass-2026!",
    accountType: "chair",
    scopeCode: "2",
    label: "worship-chair",
    holderName: "이위원장",
    notifyEmail: "chair@e2e.example.com",
  },
  finance: {
    accountId: "finance",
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
