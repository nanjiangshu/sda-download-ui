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

type Profile = {
  sub: string;
  acr?: string;
};

// Error code the sign-in page maps to a message telling the user that a
// stronger authentication method (MFA) is required.
export const ACR_NOT_ACCEPTED_ERROR = "AcrNotAccepted";

export function LsaaiOidcProvider(
  root: string,
  extraScopes: string[],
  p?: Partial<OAuthConfig<Profile>>,
  acrValues: string[] = [],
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
        // Ask the provider to authenticate the user in one of these
        // contexts, e.g. with a second factor. This is only a request, the
        // returned acr is checked in the signIn callback.
        ...(acrValues.length > 0 && { acr_values: acrValues.join(" ") }),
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
      LsaaiOidcProvider(
        root,
        config.oidcExtraScopes,
        {
          clientId: clientId,
          clientSecret: clientSecret,
          ...(config.oidcHttpTimeoutMs !== undefined && {
            httpOptions: { timeout: config.oidcHttpTimeoutMs },
          }),
        },
        config.oidcAcrValues,
      ),
    ],
    session: { strategy: "jwt" },
    pages: { signIn: "/login" },
    jwt: {
      // Bind the JWT's `exp` claim to the OAuth access token's `expiresAt`
      // so NextAuth's own expiry check aligns with the access token's TTL.
      // Called on sign-in and on every session read.
      encode: async ({ token, secret, maxAge }) => {
        const now = Math.floor(Date.now() / 1000);
        const derivedMaxAge =
          typeof token?.expiresAt === "number"
            ? Math.max(token.expiresAt - now, 0)
            : maxAge;
        return defaultEncode({
          token: token ?? {},
          secret,
          maxAge: derivedMaxAge,
        });
      },
      decode: defaultDecode,
    },
    callbacks: {
      signIn: requireAcr(config.oidcAcrValues),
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
  }
  return token;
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
  };
};

export const extractProfile: OAuthConfig<Profile>["profile"] = (profile) => {
  return { id: profile.sub };
};

// Whether the authentication context the provider reports is one of the
// required ones. No requirement means anything is accepted.
export function isAcrAccepted(acr: unknown, required: string[]): boolean {
  if (required.length === 0) return true;
  return typeof acr === "string" && required.includes(acr);
}

// signIn callback enforcing the configured authentication context. acr_values
// is only a request: the provider may still authenticate the user in a weaker
// context (e.g. without a second factor), so the acr claim of the verified ID
// token has to be checked before a session is created. NextAuth passes the ID
// token claims as `profile` since the provider sets `idToken: true`.
export function requireAcr(
  required: string[],
): NonNullable<NonNullable<NextAuthOptions["callbacks"]>["signIn"]> {
  return async ({ profile }) => {
    const acr = (profile as Profile | undefined)?.acr;
    if (isAcrAccepted(acr, required)) return true;
    console.warn(
      `Sign-in rejected: acr ${JSON.stringify(acr ?? null)} returned, required one of ${JSON.stringify(required)}`,
    );
    // Returning a URL makes NextAuth redirect there without creating a
    // session; the login page explains what went wrong.
    return `/login?error=${ACR_NOT_ACCEPTED_ERROR}`;
  };
}
