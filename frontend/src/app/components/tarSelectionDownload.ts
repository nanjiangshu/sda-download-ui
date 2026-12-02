// Client side of the TAR selection download: POST the selected fileIds once,
// get back a short download URL carrying a signed selection token, and let
// the browser fetch that URL natively (download manager, pause/resume).
// fileIds are never put in a URL, so selection size is not limited by
// request-line limits of reverse proxies.

export async function requestTarSelectionUrl(
  datasetId: string,
  fileIds: Iterable<string>,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  let resp: Response;
  try {
    resp = await fetchImpl(
      `/api/datasets/${encodeURIComponent(datasetId)}/download-selection`,
      {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fileIds: Array.from(fileIds) }),
      },
    );
  } catch {
    throw new Error(
      "Could not prepare the TAR download. Check your connection and try again.",
    );
  }

  let body: { url?: unknown; error?: unknown } = {};
  try {
    body = await resp.json();
  } catch {
    // fall through to the generic messages below
  }
  if (!resp.ok) {
    throw new Error(
      typeof body.error === "string"
        ? body.error
        : `Could not prepare the TAR download (status ${resp.status}).`,
    );
  }
  if (typeof body.url !== "string" || !body.url.startsWith("/api/")) {
    throw new Error("Could not prepare the TAR download.");
  }
  return body.url;
}

// Trigger a native browser download of a same-origin URL.
export function startBrowserDownload(url: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = "";
  link.click();
}
