import "server-only";
import { createHash } from "crypto";
import * as jose from "jose";
import type { JWT } from "next-auth/jwt";
import { getConfig } from "./config";
import { getAuthConfig } from "./auth";
import { getTokenEndpoint, verifyAccessToken } from "./oidc";

// Refresh this many seconds before the access token expires, so a token
// handed to the backend is never about to lapse mid-request. The client
// watcher fires a little later than this (see SessionExpiryWatcher).
export const REFRESH_SKEW_SECONDS = 60;

// Default absolute lifetime of a refreshable session (config
// `sessionMaxAgeSeconds`), counted from sign-in.
export const DEFAULT_SESSION_MAX_AGE_SECONDS = 12 * 60 * 60; // 12 hours

// How long a successful refresh result is reused for other requests that
// still carry the old refresh token (parallel requests, several tabs). With
// rotating refresh tokens the old one is single-use, so without this the
// second request would fail with invalid_grant and log the user out.
const RESULT_REUSE_MS = 30_000;

const DEFAULT_REFRESH_TIMEOUT_MS = 10_000;

const nowSeconds = () => Math.floor(Date.now() / 1000);

export class RefreshTokenError extends Error {
  // terminal: the refresh token is unusable (rejected by the IdP), retrying
  // will not help. Non-terminal errors are network/5xx hiccups.
  constructor(
    message: string,
    readonly terminal: boolean,
  ) {
    super(message);
    this.name = "RefreshTokenError";
  }
}

type RefreshedTokens = {
  accessToken: string;
  expiresAt: number;
  refreshToken: string;
  refreshExpiresAt?: number;
};

// In-flight (and briefly, completed) refreshes keyed by a hash of the
// refresh token, so concurrent callers share one request to the IdP.
const refreshes = new Map<string, Promise<RefreshedTokens>>();

// Exported for tests.
export function _resetRefreshCache() {
  refreshes.clear();
}

// The point in time after which the session cookie is no longer valid.
// Refreshable sessions live until the refresh token (or the configured
// absolute max age) runs out; others end with the access token.
export function sessionCookieExpiresAt(token: JWT): number | undefined {
  if (token.refreshToken) {
    const bounds = [token.sessionExpiresAt, token.refreshExpiresAt].filter(
      (v): v is number => typeof v === "number",
    );
    if (bounds.length > 0) return Math.min(...bounds);
  }
  return typeof token.expiresAt === "number" ? token.expiresAt : undefined;
}

export function needsRefresh(token: JWT, now = nowSeconds()): boolean {
  if (!token.refreshToken || token.error) return false;
  if (typeof token.expiresAt !== "number") return false;
  return token.expiresAt - now <= REFRESH_SKEW_SECONDS;
}

// Best-effort expiry of the refresh token: an explicit `refresh_expires_in`
// (Keycloak-style) or the `exp` claim when the refresh token is a JWT. Used
// only to size the session cookie; the IdP stays the authority.
export function refreshExpiryFrom(
  body: Record<string, unknown>,
  refreshToken: string,
  now: number,
): number | undefined {
  if (
    typeof body.refresh_expires_in === "number" &&
    body.refresh_expires_in > 0
  ) {
    return now + body.refresh_expires_in;
  }
  try {
    const { exp } = jose.decodeJwt(refreshToken);
    return typeof exp === "number" ? exp : undefined;
  } catch {
    return undefined; // opaque refresh token
  }
}

async function requestRefresh(refreshToken: string): Promise<RefreshedTokens> {
  const config = await getConfig();
  const { oidcClientId, oidcClientSecret } = getAuthConfig(config);
  const tokenEndpoint = await getTokenEndpoint();

  // client_secret_basic, same as openid-client (used by next-auth at sign-in).
  const basic = Buffer.from(
    `${encodeURIComponent(oidcClientId)}:${encodeURIComponent(oidcClientSecret)}`,
  ).toString("base64");

  let res: Response;
  try {
    res = await fetch(tokenEndpoint, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(
        config.oidcHttpTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS,
      ),
    });
  } catch {
    throw new RefreshTokenError("Token endpoint unreachable.", false);
  }

  const body: Record<string, unknown> = await res.json().catch(() => ({}));

  if (!res.ok) {
    // 400/401 is how the IdP says the grant is bad (invalid_grant, revoked,
    // expired, client mismatch). Anything else is treated as transient.
    // Only the status and the OAuth error code are logged, never tokens.
    const code = typeof body.error === "string" ? body.error : "unknown";
    throw new RefreshTokenError(
      `Token refresh rejected (status ${res.status}, error ${code}).`,
      res.status === 400 || res.status === 401,
    );
  }

  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new RefreshTokenError("Token response has no access_token.", true);
  }

  // Same sanity check as at sign-in: the new access token must verify
  // against the provider's JWKS before we store it.
  let payload: jose.JWTPayload;
  try {
    payload = await verifyAccessToken(body.access_token);
  } catch (e) {
    throw new RefreshTokenError(
      "Refreshed access token failed verification.",
      e instanceof jose.errors.JOSEError,
    );
  }

  const now = nowSeconds();
  const expiresAt =
    typeof body.expires_in === "number" && body.expires_in > 0
      ? now + body.expires_in
      : payload.exp;
  if (typeof expiresAt !== "number") {
    throw new RefreshTokenError("Cannot tell when the token expires.", true);
  }

  // Rotation: use the new refresh token when the IdP returns one, otherwise
  // the old one stays valid.
  const nextRefreshToken =
    typeof body.refresh_token === "string" && body.refresh_token
      ? body.refresh_token
      : refreshToken;

  return {
    accessToken: body.access_token,
    expiresAt,
    refreshToken: nextRefreshToken,
    refreshExpiresAt: refreshExpiryFrom(body, nextRefreshToken, now),
  };
}

// Run at most one refresh per refresh token at a time, and reuse a
// successful result for a short while (see RESULT_REUSE_MS).
function refreshOnce(refreshToken: string): Promise<RefreshedTokens> {
  const key = createHash("sha256").update(refreshToken).digest("hex");
  const existing = refreshes.get(key);
  if (existing) return existing;

  const pending = requestRefresh(refreshToken);
  refreshes.set(key, pending);
  pending.then(
    () => {
      const timer = setTimeout(() => {
        if (refreshes.get(key) === pending) refreshes.delete(key);
      }, RESULT_REUSE_MS);
      timer.unref?.();
    },
    () => {
      if (refreshes.get(key) === pending) refreshes.delete(key);
    },
  );
  return pending;
}

// The token to keep when the session cannot be refreshed any more. It
// carries no credentials and is already expired, so encoding it drops the
// session cookie and the user has to sign in again.
export function failedSession(now = nowSeconds()): JWT {
  return { error: "RefreshAccessTokenError", expiresAt: now };
}

// Return `token` with a fresh access token if it is about to expire and a
// refresh token is available. Never throws: on a terminal failure (or a
// transient one after the access token already expired) the returned
// token is marked with `error` and carries no credentials.
export async function refreshSessionToken(token: JWT): Promise<JWT> {
  const now = nowSeconds();
  if (!needsRefresh(token, now)) return token;

  if (
    typeof token.sessionExpiresAt === "number" &&
    token.sessionExpiresAt <= now
  ) {
    return failedSession(now);
  }

  try {
    const refreshed = await refreshOnce(token.refreshToken!);
    const next: JWT = { ...token, ...refreshed };
    delete next.error;
    if (refreshed.refreshExpiresAt === undefined) delete next.refreshExpiresAt;
    return next;
  } catch (e) {
    // Errors outside the token request itself (e.g. discovery unavailable)
    // are treated as transient.
    const terminal = e instanceof RefreshTokenError && e.terminal;
    console.warn(
      `Access token refresh failed${terminal ? "" : " (transient)"}: ${
        e instanceof Error ? e.message : "unknown error"
      }`,
    );
    const accessStillValid =
      typeof token.expiresAt === "number" && token.expiresAt > now;
    if (!terminal && accessStillValid) return token; // retry on a later request
    return failedSession(now);
  }
}
