import "server-only";
import * as crypto from "crypto";
import * as zlib from "zlib";
import * as jose from "jose";
import { getConfig } from "./config";
import { getAuthConfig } from "./auth";

/*
 * Signed, stateless "selection tokens" for the TAR download route.
 *
 * Passing every selected fileId in the download URL does not scale: reverse
 * proxies reject request lines above ~8 KB. Instead the browser POSTs the
 * selection once, the server validates it against the dataset and answers
 * with a token that the browser then uses in a plain GET (so the browser's
 * native download manager, pause/resume and Range requests keep working).
 *
 * The token does not carry fileIds. It carries a bitmap over the dataset's
 * file list in TAR order (see sortTarFiles), deflate-compressed. Selections
 * made in the UI are mostly contiguous runs, which compress to a few bytes
 * regardless of how many files they cover. A digest of the file list is
 * included so the GET can tell when the dataset changed underneath it.
 *
 * The token is an HS256 JWT bound to the user's subject and the datasetId,
 * signed with a key derived from the NextAuth secret (domain-separated via
 * HKDF so it can never be confused with a session cookie). It is not a
 * credential on its own: the GET still requires the same user's session
 * cookie, and the backend still authorizes every file with the user's
 * access token.
 */

// Long enough to cover browser-driven resume of a large download, the session
// cookie still bounds how long the token is actually usable.
export const SELECTION_TOKEN_TTL_SECONDS = 24 * 60 * 60;

const ISSUER = "sda-download-ui";
const TOKEN_TYPE = "sda-tar-selection+jwt";
const HKDF_INFO = "sda-download-ui/tar-selection/v1";

export type SelectableFile = { fileId: string; filePath: string };

export class SelectionTokenError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 409,
  ) {
    super(message);
    this.name = "SelectionTokenError";
  }
}

// Deterministic TAR order: by filePath, tie-broken by fileId so that the
// order never depends on the order the backend happened to return.
export function sortTarFiles<T extends SelectableFile>(files: T[]): T[] {
  return [...files].sort((a, b) =>
    a.filePath < b.filePath
      ? -1
      : a.filePath > b.filePath
        ? 1
        : a.fileId < b.fileId
          ? -1
          : a.fileId > b.fileId
            ? 1
            : 0,
  );
}

// Short fingerprint of the ordered file list. Changes when files are added,
// removed or renamed, which would shift the bitmap indices.
export function fileListDigest(sortedFiles: SelectableFile[]): string {
  const h = crypto.createHash("sha256");
  for (const f of sortedFiles) h.update(`${f.fileId}\t${f.filePath}\n`);
  return h.digest().subarray(0, 16).toString("base64url");
}

export function encodeSelection(
  sortedFiles: SelectableFile[],
  selected: ReadonlySet<string>,
): string {
  const bitmap = new Uint8Array(Math.ceil(sortedFiles.length / 8));
  sortedFiles.forEach((f, i) => {
    if (selected.has(f.fileId)) bitmap[i >> 3] |= 1 << (i & 7);
  });
  return zlib
    .deflateRawSync(bitmap, { level: zlib.constants.Z_BEST_COMPRESSION })
    .toString("base64url");
}

export function decodeSelection<T extends SelectableFile>(
  sortedFiles: T[],
  encoded: string,
): T[] {
  const expectedLen = Math.ceil(sortedFiles.length / 8);
  let bitmap: Buffer;
  try {
    // maxOutputLength guards against decompression bombs.
    bitmap = zlib.inflateRawSync(Buffer.from(encoded, "base64url"), {
      maxOutputLength: Math.max(expectedLen, 1),
    });
  } catch {
    throw new SelectionTokenError("Selection token is malformed.", 400);
  }
  if (bitmap.length !== expectedLen) {
    throw new SelectionTokenError("Selection token is malformed.", 400);
  }
  return sortedFiles.filter((_, i) => (bitmap[i >> 3] & (1 << (i & 7))) !== 0);
}

async function getSigningKey(): Promise<Uint8Array> {
  const config = await getConfig();
  const { nextAuthSecret } = getAuthConfig(config);
  return new Uint8Array(
    crypto.hkdfSync("sha256", nextAuthSecret, "", HKDF_INFO, 32),
  );
}

const audienceFor = (datasetId: string) => `tar-selection:${datasetId}`;

export async function createSelectionToken(opts: {
  subject: string;
  datasetId: string;
  sortedFiles: SelectableFile[];
  selected: ReadonlySet<string>;
}): Promise<string> {
  const { subject, datasetId, sortedFiles, selected } = opts;
  return new jose.SignJWT({
    n: sortedFiles.length,
    fl: fileListDigest(sortedFiles),
    sel: encodeSelection(sortedFiles, selected),
  })
    .setProtectedHeader({ alg: "HS256", typ: TOKEN_TYPE })
    .setIssuer(ISSUER)
    .setSubject(subject)
    .setAudience(audienceFor(datasetId))
    .setIssuedAt()
    .setExpirationTime(`${SELECTION_TOKEN_TTL_SECONDS}s`)
    .sign(await getSigningKey());
}

// Verify the token for this user + dataset and resolve it against the
// dataset's current file list. Returns the selected files in TAR order.
export async function resolveSelectionToken<T extends SelectableFile>(opts: {
  token: string;
  subject: string | undefined;
  datasetId: string;
  sortedFiles: T[];
}): Promise<T[]> {
  const { token, subject, datasetId, sortedFiles } = opts;
  let payload: jose.JWTPayload;
  try {
    ({ payload } = await jose.jwtVerify(token, await getSigningKey(), {
      algorithms: ["HS256"],
      typ: TOKEN_TYPE,
      issuer: ISSUER,
      audience: audienceFor(datasetId),
      requiredClaims: ["sub", "exp", "n", "fl", "sel"],
    }));
  } catch (e) {
    if (e instanceof jose.errors.JWTExpired) {
      throw new SelectionTokenError(
        "This download link has expired. Start the download again from the dataset page.",
        400,
      );
    }
    throw new SelectionTokenError(
      "Selection token is invalid. Start the download again from the dataset page.",
      400,
    );
  }
  if (!subject || payload.sub !== subject) {
    throw new SelectionTokenError(
      "This download link belongs to a different user.",
      403,
    );
  }
  if (
    payload.n !== sortedFiles.length ||
    payload.fl !== fileListDigest(sortedFiles) ||
    typeof payload.sel !== "string"
  ) {
    throw new SelectionTokenError(
      "The dataset's file list changed since the download was started. Select the files again.",
      409,
    );
  }
  return decodeSelection(sortedFiles, payload.sel);
}
