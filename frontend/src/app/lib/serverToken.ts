import "server-only";
import { cookies } from "next/headers";
import { decode, encode, type JWT } from "next-auth/jwt";
import { getConfig } from "./config";
import { getAuthConfig } from "./auth";
import * as jose from "jose";
import { verifyAccessToken } from "./oidc";
import {
  needsRefresh,
  refreshSessionToken,
  sessionCookieExpiresAt,
} from "./tokenRefresh";

export class SessionInvalidError extends Error {
  constructor(message = "Session invalid.") {
    super(message);
    this.name = "SessionInvalidError";
  }
}

async function getSecret(): Promise<string> {
  const config = await getConfig();
  const { nextAuthSecret } = getAuthConfig(config);
  return nextAuthSecret;
}

// If NextAuth ever renames its cookies (major-version bump), update every
// name here in sync. Mismatches are silent: reads return null, writes
// become no-ops, and logout leaves stale cookies behind.
export async function getCookieNames(): Promise<{
  session: string;
  csrf: string;
  callbackUrl: string;
}> {
  const { nextAuthUrl } = await getConfig();
  const useSecure = nextAuthUrl.startsWith("https://");
  return {
    session: `${useSecure ? "__Secure-" : ""}next-auth.session-token`,
    csrf: `${useSecure ? "__Host-" : ""}next-auth.csrf-token`,
    callbackUrl: `${useSecure ? "__Secure-" : ""}next-auth.callback-url`,
  };
}

// Seconds between now and the session's expiry (access token expiry, or the
// refresh bound for refreshable sessions), used when re-encrypting the cookie.
function remainingSecondsFor(token: JWT): number | null {
  const expiresAt = sessionCookieExpiresAt(token);
  if (typeof expiresAt !== "number") return null;
  const now = Math.floor(Date.now() / 1000);
  return Math.max(expiresAt - now, 0);
}

// Options for writing the session cookie ourselves, matching NextAuth's.
export function sessionCookieOptions(name: string, maxAge: number) {
  return {
    httpOnly: true,
    secure: name.startsWith("__Secure-"),
    sameSite: "lax" as const,
    path: "/",
    maxAge,
  };
}

// Decrypt the NextAuth session cookie and return the JWT payload.
export async function getServerToken(): Promise<JWT | null> {
  const store = await cookies();
  const { session } = await getCookieNames();
  const raw = store.get(session)?.value;
  if (!raw) return null;
  try {
    // decode verifies `exp` (bound to the session lifetime by auth.ts);
    const token = await decode({ token: raw, secret: await getSecret() });
    // A session whose refresh failed is dead even if the cookie lingers.
    return token?.error ? null : token;
  } catch {
    return null;
  }
}

// Refresh the session carried by an incoming request (used by proxy.ts,
// which runs before rendering and may set cookies, unlike Server
// Components). Returns the cookie to write, or null when nothing changed.
// A failed refresh returns an expired, empty cookie to drop the session.
export async function refreshRequestSession(requestCookies: {
  get(name: string): { value: string } | undefined;
}): Promise<{ name: string; value: string; maxAge: number } | null> {
  const { session: name } = await getCookieNames();
  const raw = requestCookies.get(name)?.value;
  if (!raw) return null;

  const secret = await getSecret();
  let current: JWT | null;
  try {
    current = await decode({ token: raw, secret });
  } catch {
    return null;
  }
  if (!current || !needsRefresh(current)) return null;

  const next = await refreshSessionToken(current);
  if (next === current) return null; // transient failure, retry later
  const remaining = next.error ? 0 : (remainingSecondsFor(next) ?? 0);
  if (remaining === 0) return { name, value: "", maxAge: 0 };

  const value = await encode({ token: next, secret, maxAge: remaining });
  return { name, value, maxAge: remaining };
}

// In case we need to modify the c4gh pub key and re-encrypt the cookie.
export async function updateServerToken(patch: Partial<JWT>): Promise<void> {
  const store = await cookies();
  const { session: name } = await getCookieNames();
  const raw = store.get(name)?.value;
  if (!raw) return;

  const secret = await getSecret();
  let current: JWT | null;
  try {
    current = await decode({ token: raw, secret });
  } catch {
    return;
  }
  if (!current?.accessToken) return;

  // Server actions may write cookies, so renew a nearly expired access
  // token here instead of failing verification below.
  if (needsRefresh(current)) {
    current = await refreshSessionToken(current);
    if (current.error || !current.accessToken) {
      if (store.get(name)) expireCookie(store, name);
      throw new SessionInvalidError();
    }
  }

  // Re-verify the access token against the provider before we re-encrypt.
  // This catches revocation and key rotation between sign-in and now.
  try {
    await verifyAccessToken(current.accessToken);
  } catch (e) {
    if (e instanceof jose.errors.JOSEError) {
      // Token is probably invalid: clear the session and let the caller
      // surface a "please sign in again" message.
      if (store.get(name)) expireCookie(store, name);
      throw new SessionInvalidError();
    }
    // Verification unavailable, don't touch the session, let caller retry.
    throw e;
  }

  const merged: JWT = { ...current, ...patch };
  const remaining = remainingSecondsFor(merged);
  if (remaining === null || remaining === 0) return;

  const encoded = await encode({ token: merged, secret, maxAge: remaining });

  store.set(name, encoded, sessionCookieOptions(name, remaining));
}

// Delete the NextAuth session cookie. Also cleanup any other same-origin cookies NextAuth manages (not required).
export async function clearServerToken(): Promise<void> {
  const store = await cookies();
  const { session, csrf, callbackUrl } = await getCookieNames();

  for (const name of [session, csrf, callbackUrl]) {
    if (store.get(name)) expireCookie(store, name);
  }
}

// Session-shaped view over the JWT for the rest of the app. Mostly used as a drop-in
// replacement for the old session cookie logic and also provides the public key if present.
export type SessionData = {
  token: string;
  publicKey?: { key: string; pemChecksum: string } | null;
};

export async function getSession(): Promise<SessionData | null> {
  const jwt = await getServerToken();
  if (!jwt?.accessToken) return null;
  // A refreshable session outlives its access token. If the token lapsed
  // without being renewed (proxy.ts / SessionExpiryWatcher), treat the
  // user as signed out rather than sending an expired token to the backend.
  if (
    typeof jwt.expiresAt === "number" &&
    jwt.expiresAt <= Math.floor(Date.now() / 1000)
  ) {
    return null;
  }
  return {
    token: jwt.accessToken,
    publicKey: jwt.publicKey ?? null,
  };
}

// Deletes a NextAuth cookie by emitting an expired Set-Cookie. Prefixed cookies
// (__Host- / __Secure-) require the deletion header to carry `Secure` as well,
// or the browser rejects it and the cookie stays. `cookies().delete(name)`
// doesn't set that flag, so we set the expired cookie ourselves.
function expireCookie(
  store: Awaited<ReturnType<typeof cookies>>,
  name: string,
) {
  store.set(name, "", {
    path: "/",
    maxAge: 0,
    secure: name.startsWith("__Secure-") || name.startsWith("__Host-"),
    sameSite: "lax",
    httpOnly: true,
  });
}
