import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as jose from "jose";
import type { JWT } from "next-auth/jwt";
import { testConfig } from "@/test/testConfig";
import { getTokenEndpoint, verifyAccessToken } from "./oidc";
import {
  _resetRefreshCache,
  failedSession,
  needsRefresh,
  REFRESH_SKEW_SECONDS,
  refreshSessionToken,
  sessionCookieExpiresAt,
} from "./tokenRefresh";

vi.mock("server-only", () => ({}));
vi.mock("./config", () => ({ getConfig: async () => testConfig }));
vi.mock("./auth", () => ({
  getAuthConfig: () => ({
    oidcClientId: "client id",
    oidcClientSecret: "s3cret",
  }),
}));
vi.mock("./oidc", () => ({
  getTokenEndpoint: vi.fn(),
  verifyAccessToken: vi.fn(),
}));

const TOKEN_ENDPOINT = "https://idp.example/token";
const nowSec = () => Math.floor(Date.now() / 1000);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// A token whose access token expires inside the refresh window.
function expiringToken(overrides: Partial<JWT> = {}): JWT {
  return {
    accessToken: "old-at",
    expiresAt: nowSec() + 10,
    refreshToken: "old-rt",
    sessionExpiresAt: nowSec() + 3600,
    publicKey: { key: "k", pemChecksum: "c" },
    ...overrides,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  _resetRefreshCache();
  vi.mocked(getTokenEndpoint).mockResolvedValue(TOKEN_ENDPOINT);
  vi.mocked(verifyAccessToken).mockResolvedValue({});
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  warnSpy.mockRestore();
});

describe("needsRefresh", () => {
  test("is true inside the refresh window when a refresh token exists", () => {
    const now = 1_000;
    expect(
      needsRefresh(
        { refreshToken: "rt", expiresAt: now + REFRESH_SKEW_SECONDS },
        now,
      ),
    ).toBe(true);
  });

  test("is false well before expiry", () => {
    const now = 1_000;
    expect(
      needsRefresh(
        { refreshToken: "rt", expiresAt: now + REFRESH_SKEW_SECONDS + 1 },
        now,
      ),
    ).toBe(false);
  });

  test("is false without a refresh token or after a failed refresh", () => {
    expect(needsRefresh({ expiresAt: 0 }, 1_000)).toBe(false);
    expect(
      needsRefresh(
        { refreshToken: "rt", expiresAt: 0, error: "RefreshAccessTokenError" },
        1_000,
      ),
    ).toBe(false);
  });
});

describe("sessionCookieExpiresAt", () => {
  test("follows the access token when there is no refresh token", () => {
    expect(sessionCookieExpiresAt({ expiresAt: 100 })).toBe(100);
  });

  test("uses the earlier of session max age and refresh token expiry", () => {
    expect(
      sessionCookieExpiresAt({
        expiresAt: 100,
        refreshToken: "rt",
        sessionExpiresAt: 500,
        refreshExpiresAt: 400,
      }),
    ).toBe(400);
    expect(
      sessionCookieExpiresAt({
        expiresAt: 100,
        refreshToken: "rt",
        sessionExpiresAt: 500,
      }),
    ).toBe(500);
  });
});

describe("refreshSessionToken", () => {
  test("returns the token untouched when no refresh is due", async () => {
    const token = expiringToken({ expiresAt: nowSec() + 3600 });
    await expect(refreshSessionToken(token)).resolves.toBe(token);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("posts a refresh_token grant with client_secret_basic", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "new-at", expires_in: 300 }),
    );

    await refreshSessionToken(expiringToken());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(TOKEN_ENDPOINT);
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe(
      `Basic ${Buffer.from("client%20id:s3cret").toString("base64")}`,
    );
    const body = new URLSearchParams(init.body);
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("old-rt");
  });

  test("stores the new access token and keeps the old refresh token without rotation", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "new-at", expires_in: 300 }),
    );

    const result = await refreshSessionToken(expiringToken());

    expect(verifyAccessToken).toHaveBeenCalledWith("new-at");
    expect(result.accessToken).toBe("new-at");
    expect(result.refreshToken).toBe("old-rt");
    expect(result.expiresAt).toBeGreaterThanOrEqual(nowSec() + 299);
    expect(result.publicKey).toEqual({ key: "k", pemChecksum: "c" });
    expect(result.error).toBeUndefined();
  });

  test("stores a rotated refresh token and its expiry", async () => {
    const rotated = await new jose.UnsecuredJWT({})
      .setExpirationTime(nowSec() + 7200)
      .encode();
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        access_token: "new-at",
        expires_in: 300,
        refresh_token: rotated,
      }),
    );

    const result = await refreshSessionToken(expiringToken());

    expect(result.refreshToken).toBe(rotated);
    expect(result.refreshExpiresAt).toBe(nowSec() + 7200);
  });

  test("prefers refresh_expires_in when the IdP sends it", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        access_token: "new-at",
        expires_in: 300,
        refresh_token: "opaque",
        refresh_expires_in: 1800,
      }),
    );

    const result = await refreshSessionToken(expiringToken());
    expect(result.refreshExpiresAt).toBeGreaterThanOrEqual(nowSec() + 1799);
  });

  test("falls back to the access token exp claim without expires_in", async () => {
    vi.mocked(verifyAccessToken).mockResolvedValue({ exp: nowSec() + 123 });
    fetchMock.mockResolvedValue(jsonResponse(200, { access_token: "new-at" }));

    const result = await refreshSessionToken(expiringToken());
    expect(result.expiresAt).toBe(nowSec() + 123);
  });

  test("marks the session failed when the IdP rejects the grant", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, { error: "invalid_grant", error_description: "x" }),
    );

    const result = await refreshSessionToken(expiringToken());

    expect(result.error).toBe("RefreshAccessTokenError");
    expect(result.accessToken).toBeUndefined();
    expect(result.refreshToken).toBeUndefined();
    expect(result.publicKey).toBeUndefined();
  });

  test("marks the session failed when the new access token does not verify", async () => {
    vi.mocked(verifyAccessToken).mockRejectedValue(
      new jose.errors.JWSSignatureVerificationFailed(),
    );
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "forged", expires_in: 300 }),
    );

    const result = await refreshSessionToken(expiringToken());
    expect(result.error).toBe("RefreshAccessTokenError");
  });

  test("keeps a still-valid session on a transient IdP failure", async () => {
    fetchMock.mockResolvedValue(jsonResponse(503, {}));
    const token = expiringToken({ expiresAt: nowSec() + 30 });

    await expect(refreshSessionToken(token)).resolves.toBe(token);
  });

  test("keeps a still-valid session when the IdP is unreachable", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    const token = expiringToken({ expiresAt: nowSec() + 30 });

    await expect(refreshSessionToken(token)).resolves.toBe(token);
  });

  test("fails a transient error once the access token has expired", async () => {
    fetchMock.mockResolvedValue(jsonResponse(503, {}));

    const result = await refreshSessionToken(
      expiringToken({ expiresAt: nowSec() - 5 }),
    );
    expect(result.error).toBe("RefreshAccessTokenError");
  });

  test("does not refresh past the absolute session max age", async () => {
    const result = await refreshSessionToken(
      expiringToken({ sessionExpiresAt: nowSec() - 1 }),
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.error).toBe("RefreshAccessTokenError");
  });

  test("concurrent callers with the same refresh token share one request", async () => {
    let resolveFetch!: (r: Response) => void;
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => (resolveFetch = resolve)),
    );

    const a = refreshSessionToken(expiringToken());
    const b = refreshSessionToken(expiringToken());
    resolveFetch(
      jsonResponse(200, {
        access_token: "new-at",
        expires_in: 300,
        refresh_token: "new-rt",
      }),
    );
    const [ra, rb] = await Promise.all([a, b]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ra.refreshToken).toBe("new-rt");
    expect(rb.refreshToken).toBe("new-rt");
  });

  test("a late request with the rotated-out token reuses the recent result", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        access_token: "new-at",
        expires_in: 300,
        refresh_token: "new-rt",
      }),
    );

    await refreshSessionToken(expiringToken());
    const late = await refreshSessionToken(expiringToken());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(late.accessToken).toBe("new-at");
  });

  test("a failed refresh is not cached", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(503, {}))
      .mockResolvedValueOnce(
        jsonResponse(200, { access_token: "new-at", expires_in: 300 }),
      );
    const token = expiringToken({ expiresAt: nowSec() + 30 });

    await refreshSessionToken(token);
    const second = await refreshSessionToken(token);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(second.accessToken).toBe("new-at");
  });

  test("never logs tokens or client secrets", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, { error: "invalid_grant", refresh_token: "old-rt" }),
    );

    await refreshSessionToken(expiringToken());

    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).toContain("invalid_grant");
    expect(logged).not.toContain("old-rt");
    expect(logged).not.toContain("old-at");
    expect(logged).not.toContain("s3cret");
  });
});

describe("failedSession", () => {
  test("carries no credentials and is already expired", () => {
    expect(failedSession(42)).toEqual({
      error: "RefreshAccessTokenError",
      expiresAt: 42,
    });
  });
});
