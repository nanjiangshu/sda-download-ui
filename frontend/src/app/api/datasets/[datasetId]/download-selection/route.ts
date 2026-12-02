import { NextRequest, NextResponse } from "next/server";
import * as z from "zod";
import { getSession } from "@/app/lib/serverToken";
import { getConfig } from "@/app/lib/config";
import { fetchDatasetFiles, fetchAll } from "@/app/actions/datasets";
import { errorResponse } from "@/app/lib/backendProxy";
import { createSelectionToken, sortTarFiles } from "@/app/lib/selectionToken";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Upper bound on the JSON body. ~16 MiB is several hundred thousand fileIds,
// far beyond any realistic dataset, while still bounding memory per request.
const MAX_SELECTION_BODY_BYTES = 16 * 1024 * 1024;

const SelectionBody = z.strictObject({
  fileIds: z.array(z.string().min(1).max(512)).min(1),
});

// POST /api/datasets/{datasetId}/download-selection
//   body: { "fileIds": ["...", ...] }
//   200:  { "url": "/api/datasets/{datasetId}/download.tar?selection=<token>", "fileCount": n }
//
// Exchanges an arbitrarily large selection for a short signed token, so the
// actual download can stay a plain GET the browser handles natively.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ datasetId: string }> },
) {
  const { datasetId } = await params;
  const { nextAuthUrl } = await getConfig();

  // CSRF: this endpoint has a side effect (minting a token) and relies on
  // the session cookie. SameSite=Lax already keeps the cookie off cross-site
  // POSTs; on top of that we only accept same-origin JSON requests, which a
  // cross-site <form> cannot produce and cross-site fetch() cannot send
  // without a CORS preflight that we never approve.
  const originError = checkSameOrigin(request, nextAuthUrl);
  if (originError) return errorResponse(403, originError);

  const contentType = request.headers.get("content-type") || "";
  if (!/^application\/json\s*(;|$)/i.test(contentType)) {
    return errorResponse(415, "Expected an application/json request body.");
  }

  const sessionData = await getSession();
  if (!sessionData?.token || !sessionData.subject) {
    return errorResponse(
      401,
      "Your session has expired. Please sign in again.",
    );
  }
  if (!sessionData.publicKey?.key) {
    return errorResponse(
      400,
      "No Crypt4GH public key configured. Upload your public key on the profile page before downloading files.",
    );
  }

  let rawBody: string;
  try {
    rawBody = await readBodyWithLimit(request, MAX_SELECTION_BODY_BYTES);
  } catch (e) {
    if (e instanceof BodyTooLargeError) {
      return errorResponse(413, "The file selection is too large.");
    }
    return errorResponse(400, "Could not read the request body.");
  }

  let parsed: z.infer<typeof SelectionBody>;
  try {
    parsed = SelectionBody.parse(JSON.parse(rawBody));
  } catch {
    return errorResponse(
      400,
      'Expected a JSON body of the form {"fileIds": ["...", ...]} with at least one fileId.',
    );
  }
  const requested = new Set(parsed.fileIds);

  // Resolve the selection against the dataset as the user sees it. This both
  // checks access (the backend authorizes with the user's token) and pins
  // the selection to the current file list.
  let sortedFiles;
  try {
    const allFiles = await fetchAll(async (pageToken) => {
      const page = await fetchDatasetFiles(
        sessionData.token,
        datasetId,
        pageToken,
      );
      return { items: page.files, nextPageToken: page.nextPageToken };
    });
    sortedFiles = sortTarFiles(allFiles);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Unknown error occurred";
    return errorResponse(502, `Could not reach the download backend: ${msg}`);
  }

  const known = new Set(sortedFiles.map((f) => f.fileId));
  const unknown = [...requested].filter((id) => !known.has(id)).length;
  if (unknown > 0) {
    return errorResponse(
      400,
      `${unknown} of the selected files are not part of this dataset.`,
    );
  }

  const token = await createSelectionToken({
    subject: sessionData.subject,
    datasetId,
    sortedFiles,
    selected: requested,
  });

  return NextResponse.json(
    {
      url:
        `/api/datasets/${encodeURIComponent(datasetId)}/download.tar` +
        `?selection=${encodeURIComponent(token)}`,
      fileCount: requested.size,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

// Returns an error message when the request is not provably same-origin.
// Origin is compared against the public app URL (nextAuthUrl), not the
// request URL, which may be an internal address behind a reverse proxy.
function checkSameOrigin(
  request: NextRequest,
  nextAuthUrl: string,
): string | null {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") {
    return "Cross-site requests are not allowed.";
  }
  const origin = request.headers.get("origin");
  if (origin === null) {
    return "Missing Origin header.";
  }
  if (origin !== new URL(nextAuthUrl).origin) {
    return "Cross-origin requests are not allowed.";
  }
  return null;
}

class BodyTooLargeError extends Error {}

async function readBodyWithLimit(
  request: NextRequest,
  limit: number,
): Promise<string> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    throw new BodyTooLargeError();
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf-8");
}
