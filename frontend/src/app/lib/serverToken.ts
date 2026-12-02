import "server-only";
import { cookies } from "next/headers";
import { decode, encode, type JWT } from "next-auth/jwt";
import { getConfig } from "./config";
import { getAuthConfig } from "./auth";
import * as jose from "jose";
import { verifyAccessToken } from "./oidc";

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
async function getCookieNames(): Promise<{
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

// Seconds between now and the OAuth access token's expiry, used when re-encrypting the cookie.
function remainingSecondsFor(token: JWT): number | null {
  if (typeof token.expiresAt !== "number") return null;
  const now = Math.floor(Date.now() / 1000);
  return Math.max(token.expiresAt - now, 0);
}

// Decrypt the NextAuth session cookie and return the JWT payload.
export async function getServerToken(): Promise<JWT | null> {
  const store = await cookies();
  const { session } = await getCookieNames();
  const raw = store.get(session)?.value;
  if (!raw) return null;
  try {
    // decode verifies `exp` (bound to access-token TTL by auth.ts);
    return await decode({ token: raw, secret: await getSecret() });
  } catch {
    return null;
  }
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

  store.set(name, encoded, {
    httpOnly: true,
    secure: name.startsWith("__Secure-"),
    sameSite: "lax",
    path: "/",
    maxAge: remaining,
  });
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
  // OIDC subject (`sub`) of the signed-in user, used to bind short-lived
  // server-issued tokens (e.g. TAR selection tokens) to the user.
  subject?: string;
};

export async function getSession(): Promise<SessionData | null> {
  const jwt = await getServerToken();
  if (!jwt?.accessToken) return null;
  return {
    token: jwt.accessToken,
    publicKey: jwt.publicKey ?? null,
    ...(typeof jwt.sub === "string" ? { subject: jwt.sub } : {}),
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
