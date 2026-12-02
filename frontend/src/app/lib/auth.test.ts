import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import {
  extractJWT,
  extractSession,
  extractProfile,
  LsaaiOidcProvider,
  getAuthOptions,
} from "./auth";
import { Account, User } from "next-auth";
import { decode as defaultDecode, JWT } from "next-auth/jwt";
import * as fs from "fs";
import { testConfig } from "@/test/testConfig";
import { verifyAccessToken } from "./oidc";

vi.mock("fs");

vi.mock(import("next/server"), () => {
  return {
    connection: async () => {},
  };
});

vi.mock(import("next/server"), () => {
  return {
    connection: async () => {},
  };
});

vi.mock(import("server-only"), () => {
  return {};
});

vi.mock(import("@/app/lib/config"), () => {
  return {
    getConfig: async () => testConfig,
  };
});

vi.mock("./oidc", () => ({
  verifyAccessToken: vi.fn(),
}));

describe("auth oidc", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("get LsaaiOidcProvider", async () => {
    const root = "http://root";
    const clientId = "clientId";
    const clientSecret = "clientSecret";
    const result = LsaaiOidcProvider(root, ["ga4gh_passport_v1"], {
      clientId,
      clientSecret,
    });
    expect(result).toStrictEqual({
      id: "lsaai-oidc",
      name: "LSAAI",
      type: "oauth",
      wellKnown: `${root}/.well-known/openid-configuration`,
      authorization: {
        params: {
          scope: "openid ga4gh_passport_v1",
          prompt: "login",
        },
      },
      idToken: true,
      checks: ["pkce", "state", "nonce"],
      profile: extractProfile,
      clientId,
      clientSecret,
    });
  });

  test("LsaaiOidcProvider always requests openid even when the caller omits it", () => {
    const result = LsaaiOidcProvider("http://root", []);
    expect(result).toMatchObject({
      authorization: { params: { scope: "openid" } },
    });
  });

  test("LsaaiOidcProvider does not duplicate openid if the caller includes it", () => {
    const result = LsaaiOidcProvider("http://root", [
      "openid",
      "ga4gh_passport_v1",
    ]);
    expect(result).toMatchObject({
      authorization: { params: { scope: "openid ga4gh_passport_v1" } },
    });
  });

  test("extractJWT verifies the access token and copies fields", async () => {
    vi.mocked(verifyAccessToken).mockResolvedValue({} as never);

    const account = {
      access_token: "at",
      refresh_token: "rt",
      expires_at: 1_700_000_000,
    } as Account;
    const profile = { sub: "u1" };

    const result = await extractJWT({
      token: {},
      account,
      profile,
      user: {} as User,
    });

    const nowSec = Math.floor(Date.now() / 1000);
    expect(verifyAccessToken).toHaveBeenCalledWith("at");
    expect(result).toEqual({
      accessToken: "at",
      expiresAt: 1_700_000_000,
      publicKey: null,
      refreshToken: "rt",
      refreshExpiresAt: undefined, // opaque refresh token, no expiry hint
      sessionExpiresAt: expect.any(Number),
    });
    // Default absolute session lifetime is 12 hours.
    expect(result.sessionExpiresAt).toBeGreaterThanOrEqual(nowSec + 12 * 3600);
    expect(result.sessionExpiresAt).toBeLessThanOrEqual(nowSec + 12 * 3600 + 2);
  });

  test("extractJWT honours sessionMaxAgeSeconds and refresh_expires_in", async () => {
    vi.mocked(verifyAccessToken).mockResolvedValue({} as never);
    vi.doMock("@/app/lib/config", () => ({
      getConfig: async () => ({ ...testConfig, sessionMaxAgeSeconds: 600 }),
    }));
    const { extractJWT: extract } = await import("./auth");
    const nowSec = Math.floor(Date.now() / 1000);

    const result = await extract({
      token: {},
      account: {
        access_token: "at",
        refresh_token: "rt",
        refresh_expires_in: 300,
        expires_at: nowSec + 60,
      } as unknown as Account,
      profile: { sub: "u1" },
      user: {} as User,
    });

    expect(result.sessionExpiresAt).toBeGreaterThanOrEqual(nowSec + 600);
    expect(result.sessionExpiresAt).toBeLessThanOrEqual(nowSec + 602);
    expect(result.refreshExpiresAt).toBeGreaterThanOrEqual(nowSec + 300);
    vi.doUnmock("@/app/lib/config");
  });

  test("extractJWT drops the refresh token when oidcRefreshTokens is false", async () => {
    vi.mocked(verifyAccessToken).mockResolvedValue({} as never);
    vi.doMock("@/app/lib/config", () => ({
      getConfig: async () => ({ ...testConfig, oidcRefreshTokens: false }),
    }));
    const { extractJWT: extract } = await import("./auth");

    const result = await extract({
      token: {},
      account: {
        access_token: "at",
        refresh_token: "rt",
        expires_at: 1_700_000_000,
      } as Account,
      profile: { sub: "u1" },
      user: {} as User,
    });

    expect(result).toEqual({
      accessToken: "at",
      expiresAt: 1_700_000_000,
      publicKey: null,
    });
    vi.doUnmock("@/app/lib/config");
  });

  test("extractJWT leaves a fresh session alone on later reads", async () => {
    vi.mocked(verifyAccessToken).mockClear();
    const token: JWT = {
      accessToken: "at",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      refreshToken: "rt",
    };
    await expect(extractJWT({ token } as never)).resolves.toBe(token);
    expect(verifyAccessToken).not.toHaveBeenCalled();
  });

  test("extractJWT refreshes a nearly expired session on later reads", async () => {
    vi.doMock("./tokenRefresh", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./tokenRefresh")>()),
      refreshSessionToken: vi.fn(async (t: JWT) => ({
        ...t,
        accessToken: "new-at",
      })),
    }));
    const { extractJWT: extract } = await import("./auth");
    const { refreshSessionToken } = await import("./tokenRefresh");
    const token: JWT = {
      accessToken: "at",
      expiresAt: Math.floor(Date.now() / 1000) + 5,
      refreshToken: "rt",
    };

    const result = await extract({ token } as never);

    expect(refreshSessionToken).toHaveBeenCalledWith(token);
    expect(result.accessToken).toBe("new-at");
    vi.doUnmock("./tokenRefresh");
  });

  test("extractSession exposes a refresh failure, without credentials", async () => {
    const result = await extractSession({
      session: { expires: "ignored" },
      token: { error: "RefreshAccessTokenError", expiresAt: 1_700_000_000 },
      user: { id: "", email: "", emailVerified: null },
      trigger: "update",
      newSession: null,
    });

    expect(result).toEqual({
      expires: new Date(1_700_000_000 * 1000).toISOString(),
      pemChecksum: null,
      error: "RefreshAccessTokenError",
    });
  });

  test("extractJWT does not populate the token when verification fails", async () => {
    vi.mocked(verifyAccessToken).mockRejectedValue(new Error("bad signature"));

    const account = { access_token: "at" } as Account;
    const profile = { sub: "u1" };

    await expect(
      extractJWT({ token: {}, account, profile, user: {} as User }),
    ).rejects.toThrow("bad signature");
  });

  // Chech for token leaks more strictly.
  test("extractSession never leaks sensitive JWT fields to the client", async () => {
    const ACCESS_TOKEN_SENTINEL = "ACCESS_TOKEN_SHOULD_NOT_LEAK";
    const REFRESH_TOKEN_SENTINEL = "REFRESH_TOKEN_SHOULD_NOT_LEAK";
    const PUBLIC_KEY_SENTINEL = "PUBLIC_KEY_MATERIAL_SHOULD_NOT_LEAK";

    const result = await extractSession({
      session: { expires: "ignored" },
      token: {
        accessToken: ACCESS_TOKEN_SENTINEL,
        refreshToken: REFRESH_TOKEN_SENTINEL,
        expiresAt: 1_700_000_000,
        publicKey: { key: PUBLIC_KEY_SENTINEL, pemChecksum: "abc" },
      } as JWT & { refreshToken: string },
      user: { id: "", email: "", emailVerified: null },
      trigger: "update",
      newSession: null,
    });

    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain(ACCESS_TOKEN_SENTINEL);
    expect(serialised).not.toContain(REFRESH_TOKEN_SENTINEL);
    expect(serialised).not.toContain(PUBLIC_KEY_SENTINEL);

    expect(result).toEqual({
      expires: new Date(1_700_000_000 * 1000).toISOString(),
      pemChecksum: "abc",
    });
  });

  test("extract Profile information", async () => {
    const result = await extractProfile({ sub: "sub123" }, {});
    expect(result).toStrictEqual({
      id: "sub123",
    });
  });

  test("auth config is cached", async () => {
    /* Using dynamic import in order to avoid issues with cached config values */
    const { getAuthConfig } = await import("./auth");
    const config = {
      nextAuthSecretPath: "nextAuthSecretPath",
      oidcClientSecretPath: "oidcClientSecretPath",
      oidcClientIdPath: "oidcClientIdPath",
    };
    vi.spyOn(fs, "readFileSync").mockImplementation((path) => String(path));
    const authConfig = await getAuthConfig(config);
    expect(authConfig).toStrictEqual({
      nextAuthSecret: "nextAuthSecretPath",
      oidcClientSecret: "oidcClientSecretPath",
      oidcClientId: "oidcClientIdPath",
    });
    await getAuthConfig(config);
    expect(fs.readFileSync).toHaveBeenCalledTimes(3);
  });

  test("get auth options", async () => {
    const options = await getAuthOptions();
    vi.spyOn(fs, "readFileSync").mockImplementation((path) => String(path));
    expect(options).toMatchObject({
      secret: testConfig.nextAuthSecretPath,
      providers: [
        LsaaiOidcProvider(testConfig.oidcRoot, testConfig.oidcExtraScopes, {
          clientId: testConfig.oidcClientIdPath,
          clientSecret: testConfig.oidcClientSecretPath,
        }),
      ],
      session: { strategy: "jwt" },
      pages: { signIn: "/login" },
      callbacks: {
        jwt: extractJWT,
        session: extractSession,
      },
    });
    expect(options.jwt?.encode).toBeInstanceOf(Function);
    expect(options.jwt?.decode).toBe(defaultDecode);
  });

  test("does not override the openid-client timeout when unset", async () => {
    const options = await getAuthOptions();
    const provider = options.providers[0] as { httpOptions?: unknown };
    expect(provider.httpOptions).toBeUndefined();
  });

  test("passes a configured OIDC HTTP timeout to the provider", async () => {
    vi.doMock("@/app/lib/config", () => ({
      getConfig: async () => ({ ...testConfig, oidcHttpTimeoutMs: 10_000 }),
    }));
    const { getAuthOptions: getAuthOptionsWithTimeout } =
      await import("./auth");

    const options = await getAuthOptionsWithTimeout();
    const provider = options.providers[0] as {
      httpOptions?: { timeout?: number };
    };
    expect(provider.httpOptions?.timeout).toBe(10_000);

    vi.doUnmock("@/app/lib/config");
  });

  test("jwt.encode derives maxAge from token.expiresAt", async () => {
    const options = await getAuthOptions();
    const encodeSpy = vi
      .spyOn(await import("next-auth/jwt"), "encode")
      .mockResolvedValue("stub");

    const nowSec = Math.floor(Date.now() / 1000);
    await options.jwt!.encode!({
      token: { accessToken: "at", expiresAt: nowSec + 600 },
      secret: "s",
      maxAge: 999, // should be ignored
    });

    const call = encodeSpy.mock.calls.at(-1)![0];
    expect(call.maxAge).toBeGreaterThan(500);
    expect(call.maxAge).toBeLessThanOrEqual(600);
  });

  test("jwt.encode keeps a refreshable session beyond the access token", async () => {
    const options = await getAuthOptions();
    const encodeSpy = vi
      .spyOn(await import("next-auth/jwt"), "encode")
      .mockResolvedValue("stub");

    const nowSec = Math.floor(Date.now() / 1000);
    await options.jwt!.encode!({
      token: {
        accessToken: "at",
        expiresAt: nowSec + 60,
        refreshToken: "rt",
        sessionExpiresAt: nowSec + 7200,
        refreshExpiresAt: nowSec + 3600,
      },
      secret: "s",
      maxAge: 999,
    });

    const call = encodeSpy.mock.calls.at(-1)![0];
    expect(call.maxAge).toBeGreaterThan(3500);
    expect(call.maxAge).toBeLessThanOrEqual(3600);
  });
});
