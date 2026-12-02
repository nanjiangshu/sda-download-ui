import * as z from "zod";

/**
 * Helpers for the (optional) dataset access expiry.
 *
 * The expiry of a user's access grant lives in the GA4GH visas of the token.
 * The UI deliberately does not fetch or parse visas itself (see
 * NBISweden/sda-download-ui#184); instead it expects sda-download to return the
 * expiry as an optional `accessExpiresAt` field on `GET /datasets/{datasetId}`.
 * Until the backend provides the field nothing is rendered, so this is safe to
 * ship ahead of the backend change.
 */

/** Grants expiring within this many days are flagged as "expires soon". */
export const ACCESS_EXPIRES_SOON_DAYS = 14;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Accept an RFC 3339 date-time (same format as the dataset `date` field) or a
// plain date. Anything else is treated as "unknown" rather than an error, so a
// malformed value from the backend can never break the datasets page.
const accessExpiresAtSchema = z
  .union([z.iso.datetime({ offset: true }), z.iso.date()])
  .optional()
  .catch(undefined);

export function parseAccessExpiresAt(value: unknown): string | undefined {
  return accessExpiresAtSchema.parse(value);
}

/**
 * Normalises the optional `accessExpiresAt` field of a dataset metadata
 * response: a valid value is kept, a missing or invalid one is dropped.
 */
export function withAccessExpiry<T extends { accessExpiresAt?: unknown }>(
  data: T,
): Omit<T, "accessExpiresAt"> & { accessExpiresAt?: string } {
  const { accessExpiresAt, ...rest } = data;
  const parsed = parseAccessExpiresAt(accessExpiresAt);
  return parsed === undefined ? rest : { ...rest, accessExpiresAt: parsed };
}

export type AccessExpiryStatus = "expired" | "soon" | "active";

export function getAccessExpiryStatus(
  expiresAt: string,
  now: number,
): AccessExpiryStatus {
  const remainingMs = new Date(expiresAt).getTime() - now;
  if (remainingMs <= 0) {
    return "expired";
  }
  if (remainingMs <= ACCESS_EXPIRES_SOON_DAYS * MS_PER_DAY) {
    return "soon";
  }
  return "active";
}

export function hasAccessExpiry(
  datasets: { accessExpiresAt?: string }[],
): boolean {
  return datasets.some((dataset) => dataset.accessExpiresAt !== undefined);
}
