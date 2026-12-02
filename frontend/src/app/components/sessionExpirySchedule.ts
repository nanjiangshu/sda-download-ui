// Client-side scheduling for SessionExpiryWatcher, kept free of React so it
// can be unit tested.

// setTimeout cannot wait longer than 2^31-1 ms, so long waits are chunked.
export const MAX_DELAY_MS = 20 * 24 * 60 * 60 * 1000; // 20 days

// Ask the server to refresh this long before the access token expires. It
// must be shorter than the server's REFRESH_SKEW_SECONDS (60s), otherwise
// the server sees no reason to refresh yet.
export const REFRESH_LEAD_MS = 45_000;

// Wait between attempts when a refresh did not extend the session (IdP
// briefly unavailable). The server gives up once the token has lapsed.
export const RETRY_DELAY_MS = 10_000;

export type ExpiryStep =
  | { action: "wait"; delayMs: number }
  | { action: "refresh" }
  | { action: "reload" };

// What the watcher should do next for an access token expiring at
// `expiresAt` (ms since epoch).
export function nextExpiryStep(
  expiresAt: number,
  now: number,
  refreshable: boolean,
): ExpiryStep {
  const remaining = expiresAt - now;
  if (refreshable) {
    const untilRefresh = remaining - REFRESH_LEAD_MS;
    if (untilRefresh <= 0) return { action: "refresh" };
    return { action: "wait", delayMs: Math.min(untilRefresh, MAX_DELAY_MS) };
  }
  // Without a refresh token the session simply ends: reload so the page
  // renders signed out. The +1s lets the server-side expiry pass first.
  if (remaining <= 0) return { action: "reload" };
  return { action: "wait", delayMs: Math.min(remaining + 1000, MAX_DELAY_MS) };
}

// Ask NextAuth for the session; its jwt callback refreshes the access token
// and re-sets the cookie. Returns the new access token expiry (ms since
// epoch), or null when the session is gone or the refresh failed for good.
// Throws on network errors so the caller can retry.
export async function requestSessionRefresh(
  fetchImpl: typeof fetch = fetch,
): Promise<number | null> {
  const res = await fetchImpl("/api/auth/session", {
    cache: "no-store",
    credentials: "same-origin",
  });
  if (!res.ok) throw new Error(`Session endpoint returned ${res.status}.`);
  const session: unknown = await res.json();
  if (!session || typeof session !== "object") return null;
  const { error, expires } = session as { error?: unknown; expires?: unknown };
  if (error || typeof expires !== "string") return null;
  const expiresAt = Date.parse(expires);
  return Number.isNaN(expiresAt) ? null : expiresAt;
}
