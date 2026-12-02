import { beforeEach, describe, expect, it, vi } from "vitest";
import { cookies } from "next/headers";
import { encode, decode } from "next-auth/jwt";
import {
  clearServerToken,
  getServerToken,
  updateServerToken,
  getSession,
  SessionInvalidError,
  refreshRequestSession,
} from "./serverToken";
import { verifyAccessToken } from "./oidc";
import { refreshSessionToken } from "./tokenRefresh";
import * as jose from "jose";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("./oidc", () => ({
  verifyAccessToken: vi.fn(),
}));
// The refresh grant itself is covered in tokenRefresh.test.ts; here we only
// check how serverToken reacts to its outcome.
vi.mock("./tokenRefresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tokenRefresh")>()),
  refreshSessionToken: vi.fn(),
}));

const SECRET = "test-secret-test-secret-test-secret-test";

// The tests toggle nextAuthUrl to exercise both cookie names.
const configState: { nextAuthUrl: string } = {
  nextAuthUrl: "http://localhost:3002",
};

vi.mock("./config", () => ({
  getConfig: async () => ({ nextAuthUrl: configState.nextAuthUrl }),
}));
vi.mock("./auth", () => ({
  getAuthConfig: () => ({ nextAuthSecret: SECRET }),
}));

type CookieSetOptions = {
  maxAge?: number;
  secure?: boolean;
  path?: string;
  sameSite?: "lax" | "strict" | "none";
  httpOnly?: boolean;
};

function makeStore(initial: Record<string, string> = {}) {
  const jar: Record<string, string> = { ...initial };
  return {
    get: (name: string) =>
      name in jar ? { name, value: jar[name] } : undefined,
    set: vi.fn((name: string, value: string, _opts?: CookieSetOptions) => {
      jar[name] = value;
    }),
    delete: vi.fn((name: string) => {
      delete jar[name];
    }),
    _jar: jar,
  };
}

const nowSec = () => Math.floor(Date.now() / 1000);

async function encodeCookie(
  token: Record<string, unknown>,
  maxAgeSeconds: number,
) {
  return encode({ token, secret: SECRET, maxAge: maxAgeSeconds });
}

describe("getServerToken", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configState.nextAuthUrl = "http://localhost:3002";
  });

  it("returns the decrypted JWT when the access token is still valid", async () => {
    const encoded = await encodeCookie(
      { accessToken: "at", expiresAt: nowSec() + 60, publicKey: null },
      300,
    );
    vi.mocked(cookies).mockResolvedValue(
      makeStore({ "next-auth.session-token": encoded }) as never,
    );

    const jwt = await getServerToken();
    expect(jwt).toMatchObject({ accessToken: "at", publicKey: null });
  });

  it("returns null when no cookie is present", async () => {
    vi.mocked(cookies).mockResolvedValue(makeStore() as never);
    expect(await getServerToken()).toBeNull();
  });

  it("returns null when the cookie can't be decoded", async () => {
    vi.mocked(cookies).mockResolvedValue(
      makeStore({ "next-auth.session-token": "garbage" }) as never,
    );
    expect(await getServerToken()).toBeNull();
  });

  it("returns null when the JWT has expired", async () => {
    const encoded = await encode({
      token: { accessToken: "at", expiresAt: nowSec() - 3600 },
      secret: SECRET,
      maxAge: -3600, // Must exceed next-auth's 15s decode clockTolerance so decode throws.
    });
    vi.mocked(cookies).mockResolvedValue(
      makeStore({ "next-auth.session-token": encoded }) as never,
    );
    expect(await getServerToken()).toBeNull();
  });

  it("reads the __Secure- prefixed cookie when nextAuthUrl is https", async () => {
    configState.nextAuthUrl = "https://prod.example.com";
    const encoded = await encodeCookie(
      { accessToken: "prod", expiresAt: nowSec() + 60 },
      300,
    );
    vi.mocked(cookies).mockResolvedValue(
      makeStore({
        // Non-prefixed one is deliberately present but must be ignored when in https.
        "next-auth.session-token": "wrong",
        "__Secure-next-auth.session-token": encoded,
      }) as never,
    );
    expect(await getServerToken()).toMatchObject({ accessToken: "prod" });
  });
});

describe("updateServerToken", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configState.nextAuthUrl = "http://localhost:3002";
  });

  it("merges the patch and preserves the access-token-derived lifetime", async () => {
    vi.mocked(verifyAccessToken).mockResolvedValue({} as never);
    const expiresAt = nowSec() + 3600;
    const encoded = await encodeCookie(
      { accessToken: "at", expiresAt, publicKey: null },
      7200, // deliberately longer than the access token
    );
    const store = makeStore({ "next-auth.session-token": encoded });
    vi.mocked(cookies).mockResolvedValue(store as never);

    await updateServerToken({
      publicKey: { key: "k", pemChecksum: "cs" },
    });

    expect(store.set).toHaveBeenCalledOnce();
    const [name, newCookieValue, opts] = store.set.mock.calls[0];
    expect(name).toBe("next-auth.session-token");

    const decoded = await decode({ token: newCookieValue, secret: SECRET });
    expect(decoded).toMatchObject({
      accessToken: "at",
      expiresAt,
      publicKey: { key: "k", pemChecksum: "cs" },
    });

    // maxAge should track the access token's remaining lifetime, not the
    // 7200 the cookie was originally written with, and not a fresh 30d.
    const remaining = opts?.maxAge as number;
    expect(remaining).toBeGreaterThan(3500);
    expect(remaining).toBeLessThanOrEqual(3600);
  });

  it("writes the __Secure- prefixed cookie when nextAuthUrl is https", async () => {
    configState.nextAuthUrl = "https://prod.example.com";
    const encoded = await encodeCookie(
      { accessToken: "at", expiresAt: nowSec() + 60 },
      300,
    );
    const store = makeStore({ "__Secure-next-auth.session-token": encoded });
    vi.mocked(cookies).mockResolvedValue(store as never);

    await updateServerToken({ publicKey: null });

    const [name, , opts] = store.set.mock.calls[0];
    expect(name).toBe("__Secure-next-auth.session-token");
    expect(opts?.secure).toBe(true);
  });

  it("does not create a cookie when none exists", async () => {
    const store = makeStore();
    vi.mocked(cookies).mockResolvedValue(store as never);
    await updateServerToken({ publicKey: null });
    expect(store.set).not.toHaveBeenCalled();
  });

  it("does not write when the session has already expired", async () => {
    const encoded = await encodeCookie(
      { accessToken: "at", expiresAt: nowSec() - 1 },
      300,
    );
    const store = makeStore({ "next-auth.session-token": encoded });
    vi.mocked(cookies).mockResolvedValue(store as never);

    await updateServerToken({ publicKey: null });
    expect(store.set).not.toHaveBeenCalled();
  });

  it("does not write when the JWT has no expiresAt", async () => {
    // Simulate a pre-migration cookie: no expiresAt field.
    const encoded = await encodeCookie({ accessToken: "at" }, 300);
    const store = makeStore({ "next-auth.session-token": encoded });
    vi.mocked(cookies).mockResolvedValue(store as never);

    await updateServerToken({ publicKey: null });
    expect(store.set).not.toHaveBeenCalled();
  });

  it("verifies the access token before re-encrypting", async () => {
    const encoded = await encodeCookie(
      { accessToken: "at", expiresAt: nowSec() + 60, publicKey: null },
      300,
    );
    const store = makeStore({ "next-auth.session-token": encoded });
    vi.mocked(cookies).mockResolvedValue(store as never);
    vi.mocked(verifyAccessToken).mockResolvedValue({} as never);
    await updateServerToken({ publicKey: { key: "k", pemChecksum: "cs" } });
    expect(verifyAccessToken).toHaveBeenCalledWith("at");
    expect(store.set).toHaveBeenCalledOnce();
  });

  it("clears the cookie and throws SessionInvalidError when the token is provably invalid", async () => {
    const encoded = await encodeCookie(
      { accessToken: "at", expiresAt: nowSec() + 60 },
      300,
    );
    const store = makeStore({ "next-auth.session-token": encoded });
    vi.mocked(cookies).mockResolvedValue(store as never);

    vi.mocked(verifyAccessToken).mockRejectedValue(
      new jose.errors.JWSSignatureVerificationFailed(),
    );

    await expect(updateServerToken({ publicKey: null })).rejects.toBeInstanceOf(
      SessionInvalidError,
    );
    // Only the expired-cookie write, no re-encryption.
    expect(store.set).toHaveBeenCalledTimes(1);
    expect(store.set).toHaveBeenCalledWith(
      "next-auth.session-token",
      "",
      expect.objectContaining({ maxAge: 0 }),
    );
  });

  it("does not clear the cookie when verification is unavailable", async () => {
    const encoded = await encodeCookie(
      { accessToken: "at", expiresAt: nowSec() + 60 },
      300,
    );
    const store = makeStore({ "next-auth.session-token": encoded });
    vi.mocked(cookies).mockResolvedValue(store as never);

    // Non-JOSE error simulates a network/discovery failure.
    vi.mocked(verifyAccessToken).mockRejectedValue(new Error("ECONNREFUSED"));

    await expect(updateServerToken({ publicKey: null })).rejects.toThrow(
      "ECONNREFUSED",
    );
    expect(store.set).not.toHaveBeenCalled();
  });
});

describe("clearServerToken", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configState.nextAuthUrl = "http://localhost:3002";
  });

  it("deletes the cookie when present", async () => {
    const store = makeStore({ "next-auth.session-token": "x" });
    vi.mocked(cookies).mockResolvedValue(store as never);
    await clearServerToken();
    expect(store.set).toHaveBeenCalledWith(
      "next-auth.session-token",
      "",
      expect.objectContaining({ maxAge: 0 }),
    );
  });

  it("uses the __Secure- prefixed name when nextAuthUrl is https", async () => {
    configState.nextAuthUrl = "https://prod.example.com";
    const store = makeStore({ "__Secure-next-auth.session-token": "y" });
    vi.mocked(cookies).mockResolvedValue(store as never);
    await clearServerToken();
    expect(store.set).toHaveBeenCalledWith(
      "__Secure-next-auth.session-token",
      "",
      expect.objectContaining({ maxAge: 0, secure: true }),
    );
  });

  it("does nothing when no cookie is present", async () => {
    const store = makeStore();
    vi.mocked(cookies).mockResolvedValue(store as never);
    await clearServerToken();
    expect(store.set).not.toHaveBeenCalled();
  });

  it("also deletes NextAuth csrf-token and callback-url cookies when present", async () => {
    const store = makeStore({
      "next-auth.session-token": "s",
      "next-auth.csrf-token": "c",
      "next-auth.callback-url": "u",
    });
    vi.mocked(cookies).mockResolvedValue(store as never);
    await clearServerToken();
    for (const name of [
      "next-auth.session-token",
      "next-auth.csrf-token",
      "next-auth.callback-url",
    ]) {
      expect(store.set).toHaveBeenCalledWith(
        name,
        "",
        expect.objectContaining({ maxAge: 0 }),
      );
    }
  });

  it("also deletes the prefixed csrf-token and callback-url cookies when nextAuthUrl is https", async () => {
    configState.nextAuthUrl = "https://prod.example.com";
    const store = makeStore({
      "__Secure-next-auth.session-token": "s",
      "__Host-next-auth.csrf-token": "c",
      "__Secure-next-auth.callback-url": "u",
    });
    vi.mocked(cookies).mockResolvedValue(store as never);
    await clearServerToken();
    for (const name of [
      "__Secure-next-auth.session-token",
      "__Host-next-auth.csrf-token",
      "__Secure-next-auth.callback-url",
    ]) {
      expect(store.set).toHaveBeenCalledWith(
        name,
        "",
        expect.objectContaining({ maxAge: 0, secure: true }),
      );
    }
  });

  it("only deletes cookies that are actually present", async () => {
    const store = makeStore({ "next-auth.session-token": "s" });
    vi.mocked(cookies).mockResolvedValue(store as never);
    await clearServerToken();
    expect(store.set).toHaveBeenCalledTimes(1);
    expect(store.set).toHaveBeenCalledWith(
      "next-auth.session-token",
      "",
      expect.objectContaining({ maxAge: 0 }),
    );
  });
});

describe("getSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configState.nextAuthUrl = "http://localhost:3002";
  });

  it("projects the JWT to the SessionData shape when signed in", async () => {
    const encoded = await encodeCookie(
      {
        accessToken: "at",
        expiresAt: nowSec() + 60,
        publicKey: { key: "k", pemChecksum: "cs" },
      },
      300,
    );
    vi.mocked(cookies).mockResolvedValue(
      makeStore({ "next-auth.session-token": encoded }) as never,
    );

    await expect(getSession()).resolves.toEqual({
      token: "at",
      publicKey: { key: "k", pemChecksum: "cs" },
    });
  });

  it("hides refreshToken and expiresAt from the projected shape", async () => {
    const encoded = await encodeCookie(
      {
        accessToken: "at",
        refreshToken: "rt",
        expiresAt: nowSec() + 60,
        publicKey: null,
      },
      300,
    );
    vi.mocked(cookies).mockResolvedValue(
      makeStore({ "next-auth.session-token": encoded }) as never,
    );

    const session = await getSession();
    expect(session).toEqual({ token: "at", publicKey: null });
    expect(session).not.toHaveProperty("refreshToken");
    expect(session).not.toHaveProperty("expiresAt");
  });

  it("returns null when there is no session cookie", async () => {
    vi.mocked(cookies).mockResolvedValue(makeStore() as never);
    await expect(getSession()).resolves.toBeNull();
  });

  it("returns null when the JWT has no accessToken", async () => {
    // A malformed / partially-populated JWT should not present as a signed-in
    // session to callers.
    const encoded = await encodeCookie({ expiresAt: nowSec() + 60 }, 300);
    vi.mocked(cookies).mockResolvedValue(
      makeStore({ "next-auth.session-token": encoded }) as never,
    );
    await expect(getSession()).resolves.toBeNull();
  });

  it("returns null when the JWT has expired", async () => {
    const encoded = await encode({
      token: { accessToken: "at", expiresAt: nowSec() - 3600 },
      secret: SECRET,
      // Must exceed next-auth's 15s decode clockTolerance so decode throws.
      maxAge: -3600,
    });
    vi.mocked(cookies).mockResolvedValue(
      makeStore({ "next-auth.session-token": encoded }) as never,
    );
    await expect(getSession()).resolves.toBeNull();
  });

  it("returns null when a refreshable session's access token has lapsed", async () => {
    // Cookie still valid (refresh token alive), access token not renewed.
    const encoded = await encodeCookie(
      { accessToken: "at", refreshToken: "rt", expiresAt: nowSec() - 10 },
      3600,
    );
    vi.mocked(cookies).mockResolvedValue(
      makeStore({ "next-auth.session-token": encoded }) as never,
    );
    await expect(getSession()).resolves.toBeNull();
  });

  it("returns null after a failed refresh", async () => {
    const encoded = await encodeCookie(
      { error: "RefreshAccessTokenError", expiresAt: nowSec() + 60 },
      300,
    );
    vi.mocked(cookies).mockResolvedValue(
      makeStore({ "next-auth.session-token": encoded }) as never,
    );
    await expect(getServerToken()).resolves.toBeNull();
    await expect(getSession()).resolves.toBeNull();
  });
});

describe("refresh during updateServerToken", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configState.nextAuthUrl = "http://localhost:3002";
    vi.mocked(verifyAccessToken).mockResolvedValue({} as never);
  });

  it("persists a refreshed (rotated) token together with the patch", async () => {
    const encoded = await encodeCookie(
      {
        accessToken: "old-at",
        refreshToken: "old-rt",
        expiresAt: nowSec() + 10,
        sessionExpiresAt: nowSec() + 3600,
      },
      3600,
    );
    const store = makeStore({ "next-auth.session-token": encoded });
    vi.mocked(cookies).mockResolvedValue(store as never);
    vi.mocked(refreshSessionToken).mockImplementation(async (t) => ({
      ...t,
      accessToken: "new-at",
      refreshToken: "new-rt",
      expiresAt: nowSec() + 300,
    }));

    await updateServerToken({ publicKey: { key: "k", pemChecksum: "cs" } });

    expect(verifyAccessToken).toHaveBeenCalledWith("new-at");
    const [, value, opts] = store.set.mock.calls[0];
    const decoded = await decode({ token: value, secret: SECRET });
    expect(decoded).toMatchObject({
      accessToken: "new-at",
      refreshToken: "new-rt",
      publicKey: { key: "k", pemChecksum: "cs" },
    });
    // Lifetime follows the session bound, not the 5-minute access token.
    expect(opts?.maxAge).toBeGreaterThan(3500);
  });

  it("clears the cookie and throws when the refresh failed", async () => {
    const encoded = await encodeCookie(
      { accessToken: "old-at", refreshToken: "rt", expiresAt: nowSec() + 10 },
      3600,
    );
    const store = makeStore({ "next-auth.session-token": encoded });
    vi.mocked(cookies).mockResolvedValue(store as never);
    vi.mocked(refreshSessionToken).mockResolvedValue({
      error: "RefreshAccessTokenError",
      expiresAt: nowSec(),
    });

    await expect(
      updateServerToken({ publicKey: { key: "k", pemChecksum: "cs" } }),
    ).rejects.toBeInstanceOf(SessionInvalidError);
    expect(store.set).toHaveBeenCalledWith(
      "next-auth.session-token",
      "",
      expect.objectContaining({ maxAge: 0 }),
    );
  });
});

describe("refreshRequestSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configState.nextAuthUrl = "http://localhost:3002";
  });

  const requestCookies = (jar: Record<string, string>) => ({
    get: (name: string) => (name in jar ? { value: jar[name] } : undefined),
  });

  it("does nothing without a session cookie", async () => {
    await expect(refreshRequestSession(requestCookies({}))).resolves.toBe(null);
    expect(refreshSessionToken).not.toHaveBeenCalled();
  });

  it("does nothing while the access token is fresh", async () => {
    const encoded = await encodeCookie(
      { accessToken: "at", refreshToken: "rt", expiresAt: nowSec() + 3600 },
      3600,
    );
    await expect(
      refreshRequestSession(
        requestCookies({ "next-auth.session-token": encoded }),
      ),
    ).resolves.toBeNull();
    expect(refreshSessionToken).not.toHaveBeenCalled();
  });

  it("returns a re-encrypted cookie after a successful refresh", async () => {
    const encoded = await encodeCookie(
      {
        accessToken: "old-at",
        refreshToken: "rt",
        expiresAt: nowSec() + 10,
        sessionExpiresAt: nowSec() + 3600,
      },
      3600,
    );
    vi.mocked(refreshSessionToken).mockImplementation(async (t) => ({
      ...t,
      accessToken: "new-at",
      expiresAt: nowSec() + 300,
    }));

    const update = await refreshRequestSession(
      requestCookies({ "next-auth.session-token": encoded }),
    );

    expect(update?.name).toBe("next-auth.session-token");
    expect(update?.maxAge).toBeGreaterThan(3500);
    const decoded = await decode({ token: update!.value, secret: SECRET });
    expect(decoded?.accessToken).toBe("new-at");
  });

  it("returns an expired cookie when the refresh failed", async () => {
    const encoded = await encodeCookie(
      { accessToken: "old-at", refreshToken: "rt", expiresAt: nowSec() + 10 },
      3600,
    );
    vi.mocked(refreshSessionToken).mockResolvedValue({
      error: "RefreshAccessTokenError",
      expiresAt: nowSec(),
    });

    await expect(
      refreshRequestSession(
        requestCookies({ "next-auth.session-token": encoded }),
      ),
    ).resolves.toEqual({
      name: "next-auth.session-token",
      value: "",
      maxAge: 0,
    });
  });

  it("leaves the cookie alone after a transient failure", async () => {
    const encoded = await encodeCookie(
      { accessToken: "old-at", refreshToken: "rt", expiresAt: nowSec() + 10 },
      3600,
    );
    vi.mocked(refreshSessionToken).mockImplementation(async (t) => t);

    await expect(
      refreshRequestSession(
        requestCookies({ "next-auth.session-token": encoded }),
      ),
    ).resolves.toBeNull();
  });
});
