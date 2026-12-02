// Dev-only switches (design 9.10.1 B, Q47): exact project id list + setting; anything else is production.
import { afterEach, describe, expect, it } from "vitest";
import { adminTotpOff, isDevProject } from "../../src/lib/env";

const saved = { p: process.env.GCLOUD_PROJECT, t: process.env.ADMIN_TOTP };
afterEach(() => {
  process.env.GCLOUD_PROJECT = saved.p;
  if (saved.t === undefined) delete process.env.ADMIN_TOTP;
  else process.env.ADMIN_TOTP = saved.t;
});

describe("env", () => {
  it("isDevProject matches the exact list only", () => {
    expect(isDevProject("epc-claims-dev")).toBe(true);
    expect(isDevProject("epc-claims-restore-dev")).toBe(false);
    expect(isDevProject("epc-claims-prod")).toBe(false);
    expect(isDevProject("")).toBe(false);
  });

  it("adminTotpOff needs both the listed project and ADMIN_TOTP=off", () => {
    process.env.ADMIN_TOTP = "off";
    process.env.GCLOUD_PROJECT = "epc-claims-dev";
    expect(adminTotpOff()).toBe(true);
    process.env.GCLOUD_PROJECT = "epc-claims-prod";
    expect(adminTotpOff()).toBe(false);
    process.env.GCLOUD_PROJECT = "x-dev";
    expect(adminTotpOff()).toBe(false);
    process.env.GCLOUD_PROJECT = "epc-claims-dev";
    process.env.ADMIN_TOTP = "on";
    expect(adminTotpOff()).toBe(false);
  });
});
