import "next-auth/jwt";
import "next-auth";

declare module "next-auth/jwt" {
  interface JWT {
    accessToken?: string;
    // Access token expiry, seconds since epoch.
    expiresAt?: number;
    // OIDC refresh token. Server-side only: it lives in the encrypted JWT
    // and must never be returned from the session callback.
    refreshToken?: string;
    // Refresh token expiry when the provider reveals it, seconds since epoch.
    refreshExpiresAt?: number;
    // Absolute expiry of a refreshable session, seconds since epoch.
    sessionExpiresAt?: number;
    // Set when refreshing failed for good; the session must be discarded.
    error?: "RefreshAccessTokenError";
    publicKey?: {
      key: string;
      pemChecksum: string;
    } | null;
  }
}

declare module "next-auth" {
  interface Session {
    pemChecksum?: string | null;
    error?: "RefreshAccessTokenError";
  }
}
