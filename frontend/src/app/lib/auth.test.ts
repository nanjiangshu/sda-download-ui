import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import {
  extractJWT,
  extractSession,
  extractProfile,
  LsaaiOidcProvider,
  getAuthOptions,
  isAcrAccepted,
  requireAcr,
} from "./auth";
import { ACR_NOT_ACCEPTED_ERROR } from "./constants";
import { Account, User } from "next-auth";
import type { OAuthConfig } from "next-auth/providers/index";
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

const MFA = "https://refeds.org/profile/mfa";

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

  test("LsaaiOidcProvider sends no acr_values by default", () => {
    const result = LsaaiOidcProvider("http://root", []) as OAuthConfig<never>;
    const auth = result.authorization as { params: Record<string, unknown> };
    expect(auth.params).not.toHaveProperty("acr_values");
  });

  test("LsaaiOidcProvider requests the configured acr values", () => {
    const result = LsaaiOidcProvider("http://root", [], undefined, [
      MFA,
      "https://example.org/loa3",
    ]);
    expect(result).toMatchObject({
      authorization: {
        params: {
          scope: "openid",
          prompt: "login",
          acr_values: `${MFA} https://example.org/loa3`,
        },
      },
    });
  });

  test("isAcrAccepted accepts anything when nothing is required", () => {
    expect(isAcrAccepted(undefined, [])).toBe(true);
    expect(isAcrAccepted("whatever", [])).toBe(true);
  });

  test("isAcrAccepted requires one of the configured values", () => {
    expect(isAcrAccepted(MFA, [MFA])).toBe(true);
    expect(isAcrAccepted(MFA, ["https://example.org/loa3", MFA])).toBe(true);
    expect(isAcrAccepted("https://example.org/loa3", [MFA])).toBe(false);
    expect(isAcrAccepted(undefined, [MFA])).toBe(false);
    expect(isAcrAccepted("", [MFA])).toBe(false);
    expect(isAcrAccepted([MFA], [MFA])).toBe(false);
  });

  const signInInput = (profile?: Record<string, unknown>) => ({
    user: {} as User,
    account: null,
    profile: profile as never,
  });

  test("requireAcr allows sign-in when no acr is required", async () => {
    const signIn = requireAcr([]);
    expect(await signIn(signInInput({ sub: "u1" }))).toBe(true);
  });

  test("requireAcr allows sign-in when the ID token acr matches", async () => {
    const signIn = requireAcr([MFA]);
    expect(await signIn(signInInput({ sub: "u1", acr: MFA }))).toBe(true);
  });

  test("requireAcr redirects to the login page when MFA was not used", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const signIn = requireAcr([MFA]);
    const expected = `/login?error=${ACR_NOT_ACCEPTED_ERROR}`;
    expect(
      await signIn(
        signInInput({
          sub: "u1",
          acr: "urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport",
        }),
      ),
    ).toBe(expected);
    expect(await signIn(signInInput({ sub: "u1" }))).toBe(expected);
    expect(await signIn(signInInput())).toBe(expected);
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

    expect(verifyAccessToken).toHaveBeenCalledWith("at");
    expect(result).toEqual({
      accessToken: "at",
      expiresAt: 1_700_000_000,
      publicKey: null,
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

  test("get auth options wires the configured acr values", async () => {
    vi.doMock("@/app/lib/config", () => ({
      getConfig: async () => ({ ...testConfig, oidcAcrValues: [MFA] }),
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(fs, "readFileSync").mockImplementation((path) => String(path));
    const { getAuthOptions: getAuthOptionsWithAcr } = await import("./auth");

    const options = await getAuthOptionsWithAcr();
    expect(options.providers[0]).toMatchObject({
      authorization: { params: { acr_values: MFA } },
    });
    const signIn = options.callbacks!.signIn!;
    expect(await signIn(signInInput({ sub: "u1", acr: MFA }))).toBe(true);
    expect(await signIn(signInInput({ sub: "u1" }))).toBe(
      `/login?error=${ACR_NOT_ACCEPTED_ERROR}`,
    );

    vi.doUnmock("@/app/lib/config");
  });
});
