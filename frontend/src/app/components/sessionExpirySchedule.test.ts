import { describe, expect, it, vi } from "vitest";
import {
  MAX_DELAY_MS,
  nextExpiryStep,
  REFRESH_LEAD_MS,
  requestSessionRefresh,
} from "./sessionExpirySchedule";

const NOW = 1_700_000_000_000;

describe("nextExpiryStep", () => {
  it("reloads at expiry when the session cannot be refreshed", () => {
    expect(nextExpiryStep(NOW, NOW, false)).toEqual({ action: "reload" });
    expect(nextExpiryStep(NOW + 5_000, NOW, false)).toEqual({
      action: "wait",
      delayMs: 6_000,
    });
  });

  it("refreshes ahead of expiry when a refresh token is available", () => {
    expect(nextExpiryStep(NOW + 300_000, NOW, true)).toEqual({
      action: "wait",
      delayMs: 300_000 - REFRESH_LEAD_MS,
    });
    expect(nextExpiryStep(NOW + REFRESH_LEAD_MS, NOW, true)).toEqual({
      action: "refresh",
    });
  });

  it("refreshes immediately when the access token already lapsed", () => {
    expect(nextExpiryStep(NOW - 60_000, NOW, true)).toEqual({
      action: "refresh",
    });
  });

  it("refreshes inside the server's refresh window", () => {
    // The server refreshes when <= 60s remain; the client must not ask
    // earlier than that or the call would be a no-op.
    expect(REFRESH_LEAD_MS).toBeLessThan(60_000);
  });

  it("caps long waits below the setTimeout limit", () => {
    const far = NOW + 100 * 24 * 60 * 60 * 1000;
    expect(nextExpiryStep(far, NOW, true)).toEqual({
      action: "wait",
      delayMs: MAX_DELAY_MS,
    });
    expect(nextExpiryStep(far, NOW, false)).toEqual({
      action: "wait",
      delayMs: MAX_DELAY_MS,
    });
  });
});

function sessionResponse(body: unknown, status = 200) {
  return vi.fn().mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

describe("requestSessionRefresh", () => {
  it("returns the refreshed expiry from /api/auth/session", async () => {
    const expires = new Date(NOW + 300_000).toISOString();
    const fetchMock = sessionResponse({ expires, pemChecksum: null });

    await expect(requestSessionRefresh(fetchMock)).resolves.toBe(NOW + 300_000);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/auth/session",
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("returns null when the refresh failed", async () => {
    const fetchMock = sessionResponse({
      expires: new Date(NOW).toISOString(),
      error: "RefreshAccessTokenError",
    });
    await expect(requestSessionRefresh(fetchMock)).resolves.toBeNull();
  });

  it("returns null when there is no session any more", async () => {
    await expect(requestSessionRefresh(sessionResponse({}))).resolves.toBe(
      null,
    );
    await expect(requestSessionRefresh(sessionResponse(null))).resolves.toBe(
      null,
    );
  });

  it("throws on server errors so the watcher retries", async () => {
    await expect(
      requestSessionRefresh(sessionResponse({}, 500)),
    ).rejects.toThrow("500");
  });
});
