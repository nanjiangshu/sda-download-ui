// We currently cap the maximum number of files that can be requested in one TAR to
// keep the request line limit <8KB and to avoid DoS risks. This can be relaxed in the
// future if we implement a more robust request format (e.g. POST with JSON body).
export const MAX_TAR_SELECTION = 200;

// Sign-in error code used when the OIDC provider authenticated the user in an
// authentication context (acr) that is not one of the configured
// `oidcAcrValues`, e.g. without multi-factor authentication. Set by the
// signIn callback in auth.ts and shown by the login page.
export const ACR_NOT_ACCEPTED_ERROR = "AcrNotAccepted";
