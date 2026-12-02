import "server-only";
import type { NextAuthOptions } from "next-auth";
import type { OAuthConfig, Provider } from "next-auth/providers/index";
import {
  encode as defaultEncode,
  decode as defaultDecode,
} from "next-auth/jwt";
import { Config, getConfig } from "./config";
import fs from "fs";
import { verifyAccessToken } from "./oidc";
import {
  DEFAULT_SESSION_MAX_AGE_SECONDS,
  refreshExpiryFrom,
  refreshSessionToken,
  sessionCookieExpiresAt,
} from "./tokenRefresh";

type Profile = {
  sub: string;
};

export function LsaaiOidcProvider(
  root: string,
  extraScopes: string[],
  p?: Partial<OAuthConfig<Profile>>,
): Provider {
  const scopes = Array.from(new Set(["openid", ...extraScopes]));

  const defaults: OAuthConfig<Profile> = {
    id: "lsaai-oidc",
    name: "LSAAI",
    type: "oauth",
    wellKnown: `${root}/.well-known/openid-configuration`,
    authorization: {
      params: {
        scope: scopes.join(" "),
        prompt: "login",
      },
    },
    idToken: true,
    checks: ["pkce", "state", "nonce"],
    profile: extractProfile,
  };
  return {
    ...defaults,
    ...(p || {}),
  };
}

export const getAuthConfig = (() => {
  let nextAuthSecret: string | null = null;
  let oidcClientSecret: string | null = null;
  let oidcClientId: string | null = null;

  return (
    config: Pick<
      Config,
      "nextAuthSecretPath" | "oidcClientSecretPath" | "oidcClientIdPath"
    >,
  ): Record<"nextAuthSecret" | "oidcClientSecret" | "oidcClientId", string> => {
    if (nextAuthSecret === null) {
      nextAuthSecret = fs
        .readFileSync(config.nextAuthSecretPath, "utf-8")
        .trim();
    }
    if (oidcClientSecret === null) {
      oidcClientSecret = fs
        .readFileSync(config.oidcClientSecretPath, "utf-8")
        .trim();
    }
    if (oidcClientId === null) {
      oidcClientId = fs.readFileSync(config.oidcClientIdPath, "utf-8").trim();
    }
    return {
      nextAuthSecret,
      oidcClientSecret,
      oidcClientId,
    };
  };
})();

export async function getAuthOptions(): Promise<NextAuthOptions> {
  const config = await getConfig();
  const {
    nextAuthSecret,
    oidcClientSecret: clientSecret,
    oidcClientId: clientId,
  } = getAuthConfig(config);
  const url = config.nextAuthUrl;

  const root = config.oidcRoot;
  if (!process.env.NEXTAUTH_URL && url) {
    process.env.NEXTAUTH_URL = url;
  }
  return {
    secret: nextAuthSecret,
    providers: [
      LsaaiOidcProvider(root, config.oidcExtraScopes, {
        clientId: clientId,
        clientSecret: clientSecret,
        ...(config.oidcHttpTimeoutMs !== undefined && {
          httpOptions: { timeout: config.oidcHttpTimeoutMs },
        }),
      }),
    ],
    session: { strategy: "jwt" },
    pages: { signIn: "/login" },
    jwt: {
      // Bind the JWT's `exp` claim to the session lifetime: the access
      // token's `expiresAt` for plain sessions, or the refresh token /
      // sessionMaxAgeSeconds bound for refreshable ones (see
      // sessionCookieExpiresAt). Called on sign-in and on every session read.
      encode: async ({ token, secret, maxAge }) => {
        const now = Math.floor(Date.now() / 1000);
        const expiresAt = token ? sessionCookieExpiresAt(token) : undefined;
        const derivedMaxAge =
          typeof expiresAt === "number" ? Math.max(expiresAt - now, 0) : maxAge;
        return defaultEncode({
          token: token ?? {},
          secret,
          maxAge: derivedMaxAge,
        });
      },
      decode: defaultDecode,
    },
    callbacks: {
      jwt: extractJWT,
      session: extractSession,
    },
  };
}

export const extractJWT: NonNullable<
  NonNullable<NextAuthOptions["callbacks"]>["jwt"]
> = async (input) => {
  const { token, account, profile } = input;
  if (profile?.sub && account?.access_token) {
    // Verify the access token's signature against the provider JWKS before storing it.
    // NextAuth has already verified the id token, this is a sanity check at this point.
    await verifyAccessToken(account.access_token);

    token.accessToken = account.access_token;
    token.expiresAt = account.expires_at; // seconds since epoch, per OAuth spec
    token.publicKey = null;

    // Keep the refresh token (server-side, encrypted) when the IdP issued
    // one. Depending on the IdP this needs `offline_access` in
    // oidcExtraScopes.
    const config = await getConfig();
    if (
      config.oidcRefreshTokens !== false &&
      typeof account.refresh_token === "string" &&
      account.refresh_token
    ) {
      const now = Math.floor(Date.now() / 1000);
      token.refreshToken = account.refresh_token;
      token.refreshExpiresAt = refreshExpiryFrom(
        account as Record<string, unknown>,
        account.refresh_token,
        now,
      );
      token.sessionExpiresAt =
        now + (config.sessionMaxAgeSeconds ?? DEFAULT_SESSION_MAX_AGE_SECONDS);
    }
    return token;
  }

  // Every later session read (e.g. GET /api/auth/session from
  // SessionExpiryWatcher) renews the access token shortly before it expires.
  return refreshSessionToken(token);
};

export const extractSession: NonNullable<
  NonNullable<NextAuthOptions["callbacks"]>["session"]
> = async (input) => {
  const { session, token } = input;
  // Security note: anything returned from this callback is reachable from
  // the browser via useSession() / GET /api/auth/session.
  return {
    ...session,
    ...(token?.expiresAt
      ? { expires: new Date(token.expiresAt * 1000).toISOString() }
      : {}),
    pemChecksum: token?.publicKey?.pemChecksum ?? null,
    ...(token?.error ? { error: token.error } : {}),
  };
};

export const extractProfile: OAuthConfig<Profile>["profile"] = (profile) => {
  return { id: profile.sub };
};
