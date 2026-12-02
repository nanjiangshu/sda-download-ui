import { NextRequest, NextResponse } from "next/server";
import {
  refreshRequestSession,
  sessionCookieOptions,
} from "@/app/lib/serverToken";

export async function proxy(request: NextRequest) {
  // Renew a nearly expired access token before the page renders, so Server
  // Components (which cannot set cookies) see a fresh token. The updated
  // cookie is put on the forwarded request and on the response.
  let sessionUpdate: Awaited<ReturnType<typeof refreshRequestSession>> = null;
  try {
    sessionUpdate = await refreshRequestSession(request.cookies);
  } catch {
    // Never block rendering on a refresh problem; the page falls back to
    // the existing session handling.
  }
  if (sessionUpdate) {
    // Mutates request.headers, so do this before copying them below.
    if (sessionUpdate.maxAge > 0) {
      request.cookies.set(sessionUpdate.name, sessionUpdate.value);
    } else {
      request.cookies.delete(sessionUpdate.name);
    }
  }

  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");

  // Detect whether this request came in over HTTPS and set the CSP below accordingly.
  const isHttps =
    request.nextUrl.protocol === "https:" ||
    request.headers.get("x-forwarded-proto") === "https";

  // - 'unsafe-eval' only in development because React complains.
  const isDev = process.env.NODE_ENV === "development" && !isHttps;
  const scriptSrc = [
    "'self'",
    `'nonce-${nonce}'`,
    "'strict-dynamic'",
    ...(isDev ? ["'unsafe-eval'"] : []),
  ].join(" ");

  // - 'strict-dynamic' + nonce covers Next.js's inline hydration/streaming
  //   scripts and any scripts they subsequently load, without listing hosts.
  // - style-src needs 'unsafe-inline': Bootstrap, Radix UI and any React
  //   `style={{...}}` prop (e.g. the progress bar width) inject inline styles.
  //   Nonce-based styles are not supported for style attributes.
  // - connect-src 'self' is enough: the client only talks to /api/*.
  // - form-action 'self': next-auth POSTs to /api/auth/signin/... before it
  //   redirects to the OIDC provider (redirects are exempt from form-action).
  // - frame-ancestors 'none': the app doesn't need to be embedded.
  // Note: X-Content-Type-Options: nosniff is set globally via next.config.ts.
  const csp = [
    `default-src 'self'`,
    `script-src ${scriptSrc}`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: blob:`,
    `font-src 'self'`, //optional, covered by default-src 'self'
    `connect-src 'self'`, // optional, covered by default-src 'self'
    `form-action 'self'`, // optional, covered by default-src 'self'
    `frame-ancestors 'none'`,
    `base-uri 'self'`,
    `object-src 'none'`,
    ...(isHttps ? [`upgrade-insecure-requests`] : []),
  ].join("; ");

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  // Next.js reads this to nonce its injected <script> tags.
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  if (sessionUpdate) {
    response.cookies.set(
      sessionUpdate.name,
      sessionUpdate.value,
      sessionCookieOptions(sessionUpdate.name, sessionUpdate.maxAge),
    );
  }
  return response;
}

export const config = {
  matcher: [
    // Skip API routes (browsers don't render those; CSP doesn't apply),
    // static assets and prefetches.
    {
      source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
