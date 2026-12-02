// Dev-only RATE_LIMITS=off switch (design 9.13, 9.10.1 B): honoured only in an exact listed dev project id.
import { afterEach, describe, expect, it } from "vitest";
import { rateLimitsOff } from "../../src/lib/rateLimit";

const saved = { p: process.env.GCLOUD_PROJECT, r: process.env.RATE_LIMITS };
afterEach(() => {
  process.env.GCLOUD_PROJECT = saved.p;
  if (saved.r === undefined) delete process.env.RATE_LIMITS;
  else process.env.RATE_LIMITS = saved.r;
});

describe("rateLimitsOff", () => {
  it("is on only for RATE_LIMITS=off in a listed dev project", () => {
    process.env.RATE_LIMITS = "off";
    process.env.GCLOUD_PROJECT = "epc-claims-dev";
    expect(rateLimitsOff()).toBe(true);
    process.env.GCLOUD_PROJECT = "epc-claims";
    expect(rateLimitsOff()).toBe(false);
    process.env.GCLOUD_PROJECT = "epc-claims-dev-prod";
    expect(rateLimitsOff()).toBe(false);
    process.env.GCLOUD_PROJECT = "epc-claims-restore-dev"; // ends in -dev but is not listed
    expect(rateLimitsOff()).toBe(false);
    process.env.GCLOUD_PROJECT = "";
    expect(rateLimitsOff()).toBe(false);
    process.env.GCLOUD_PROJECT = "epc-claims-dev";
    delete process.env.RATE_LIMITS;
    expect(rateLimitsOff()).toBe(false);
  });
});
