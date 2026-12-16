import { describe, expect, it } from "vitest";
import {
  carriedLastDay, carriedLastDayUsable, churchToday, daysLeft, endText, expiryOfLastDay, isLastDayInRange, lastDayBounds,
  lastDayOfExpiry,
} from "./dates";

// 2026-12-15 10:00 PST = 18:00 UTC
const NOW = Date.UTC(2026, 11, 15, 18, 0);

describe("9.10.2 A last-day range", () => {
  it("default is today + 90, range tomorrow .. today + 365 (Pacific church date)", () => {
    expect(lastDayBounds(NOW)).toEqual({ min: "2026-12-16", max: "2027-12-15", fallback: "2027-03-15" });
  });

  it("uses the Pacific date, not UTC, near midnight", () => {
    // 2026-12-16 07:30 UTC is still 2026-12-15 23:30 in Los Angeles
    const late = Date.UTC(2026, 11, 16, 7, 30);
    expect(churchToday(late)).toBe("2026-12-15");
    expect(lastDayBounds(late).min).toBe("2026-12-16");
    // 08:00 UTC = midnight PST: the next church day
    expect(churchToday(Date.UTC(2026, 11, 16, 8, 0))).toBe("2026-12-16");
  });

  it("accepts exactly min and max, rejects today, past max, and bad strings", () => {
    expect(isLastDayInRange("2026-12-16", NOW)).toBe(true);
    expect(isLastDayInRange("2027-12-15", NOW)).toBe(true);
    expect(isLastDayInRange("2026-12-15", NOW)).toBe(false);
    expect(isLastDayInRange("2027-12-16", NOW)).toBe(false);
    expect(isLastDayInRange("2027-02-30", NOW)).toBe(false);
    expect(isLastDayInRange("", NOW)).toBe(false);
  });

  it("handles a leap year in the range (2028-02-29)", () => {
    const now = Date.UTC(2027, 5, 1, 18);
    expect(lastDayBounds(now).max).toBe("2028-05-31");
    expect(isLastDayInRange("2028-02-29", now)).toBe(true);
  });
});

describe("expiry and the shown last day", () => {
  it("expiry is 00:00 America/Los_Angeles of the next day (PST and PDT)", () => {
    expect(expiryOfLastDay("2027-03-15")).toBe(Date.UTC(2027, 2, 16, 7)); // PDT (UTC-7)
    expect(expiryOfLastDay("2027-01-10")).toBe(Date.UTC(2027, 0, 11, 8)); // PST (UTC-8)
    expect(expiryOfLastDay("nope")).toBeNull();
  });

  it("shows the chosen day for a full-day expiry and the cut day for a server-cut expiry", () => {
    expect(lastDayOfExpiry(expiryOfLastDay("2027-03-15")!)).toBe("2027-03-15");
    // cut to auth_time + 366 days in the afternoon: that day is the last day
    expect(lastDayOfExpiry(Date.UTC(2027, 11, 16, 22))).toBe("2027-12-16");
    expect(endText(expiryOfLastDay("2027-03-15"))).toBe("2027년 3월 15일");
    expect(endText(null)).toBe("");
  });

  it("D7 carries the server expiry's Pacific date minus one day, usable only from tomorrow on", () => {
    expect(carriedLastDay(expiryOfLastDay("2027-03-15"))).toBe("2027-03-15");
    expect(carriedLastDay(null)).toBeNull();
    expect(carriedLastDayUsable("2026-12-16", NOW)).toBe(true);
    expect(carriedLastDayUsable("2026-12-15", NOW)).toBe(false);
    expect(carriedLastDayUsable(null, NOW)).toBe(false);
  });

  it("days left rounds up and never goes negative", () => {
    expect(daysLeft(NOW + 6.2 * 86_400_000, NOW)).toBe(7);
    expect(daysLeft(NOW - 1000, NOW)).toBe(0);
  });
});
