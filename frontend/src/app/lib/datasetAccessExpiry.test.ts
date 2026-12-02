import { describe, expect, test } from "vitest";
import {
  ACCESS_EXPIRES_SOON_DAYS,
  getAccessExpiryStatus,
  hasAccessExpiry,
  parseAccessExpiresAt,
  withAccessExpiry,
} from "./datasetAccessExpiry";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-12-02T12:00:00Z");

describe("parseAccessExpiresAt", () => {
  test.each([
    "2027-01-31T23:59:59Z",
    "2027-01-31T23:59:59.123Z",
    "2027-01-31T23:59:59+01:00",
    "2027-01-31",
  ])("accepts %s", (value) => {
    expect(parseAccessExpiresAt(value)).toBe(value);
  });

  test.each([undefined, null, "", "soon", "2027-13-01", 1798761599, {}])(
    "returns undefined for %s",
    (value) => {
      expect(parseAccessExpiresAt(value)).toBeUndefined();
    },
  );
});

describe("withAccessExpiry", () => {
  test("leaves other fields untouched and drops an invalid expiry", () => {
    expect(
      withAccessExpiry({ datasetId: "ds1", accessExpiresAt: "x" }),
    ).toEqual({ datasetId: "ds1" });
  });

  test("keeps a valid expiry", () => {
    expect(
      withAccessExpiry({ datasetId: "ds1", accessExpiresAt: "2027-01-31" }),
    ).toEqual({ datasetId: "ds1", accessExpiresAt: "2027-01-31" });
  });
});

describe("getAccessExpiryStatus", () => {
  test.each([
    { offsetMs: -DAY, expected: "expired" },
    { offsetMs: 0, expected: "expired" },
    { offsetMs: 1, expected: "soon" },
    { offsetMs: ACCESS_EXPIRES_SOON_DAYS * DAY, expected: "soon" },
    { offsetMs: ACCESS_EXPIRES_SOON_DAYS * DAY + 1, expected: "active" },
    { offsetMs: 365 * DAY, expected: "active" },
  ])("now + $offsetMs ms is $expected", ({ offsetMs, expected }) => {
    const expiresAt = new Date(now + offsetMs).toISOString();
    expect(getAccessExpiryStatus(expiresAt, now)).toBe(expected);
  });
});

describe("hasAccessExpiry", () => {
  test("is false when no dataset carries an expiry", () => {
    expect(hasAccessExpiry([])).toBe(false);
    expect(hasAccessExpiry([{}, {}])).toBe(false);
  });

  test("is true when at least one dataset carries an expiry", () => {
    expect(hasAccessExpiry([{}, { accessExpiresAt: "2027-01-31" }])).toBe(true);
  });
});
