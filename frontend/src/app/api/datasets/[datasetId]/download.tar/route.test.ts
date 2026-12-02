import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { GET, HEAD } from "./route";
import { NextRequest } from "next/server";
import type { SessionData } from "@/app/lib/serverToken";
import { createSelectionToken, sortTarFiles } from "@/app/lib/selectionToken";

const sdaBaseUrl = "http://test.local";

vi.mock(import("next/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, connection: async () => {} };
});
vi.mock(import("server-only"), () => ({}));
vi.mock("@/app/lib/config", () => ({
  getConfig: async () => ({
    sdaBaseUrl,
  }),
}));

vi.mock("@/app/lib/auth", () => ({
  getAuthConfig: () => ({
    nextAuthSecret: "test-secret-test-secret-test-secret-test",
  }),
}));

const sessionState: { current: SessionData | null } = { current: null };
vi.mock("@/app/lib/serverToken", () => ({
  getSession: async () => sessionState.current,
  updateServerToken: async () => undefined,
  clearServerToken: async () => undefined,
}));

type MockFile = {
  fileId: string;
  filePath: string;
  size: number;
  decryptedSize: number;
  checksums: never[];
  downloadUrl: string;
};

const datasetState: {
  metadata: { datasetId: string; date: string; files: number; size: number };
  files: MockFile[];
  metadataError: Error | null;
  filesError: Error | null;
} = {
  metadata: {
    datasetId: "ds1",
    date: "2024-01-01T00:00:00Z",
    files: 2,
    size: 30,
  },
  files: [],
  metadataError: null,
  filesError: null,
};

vi.mock(import("@/app/actions/datasets"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fetchDatasetMetadata: async () => {
      if (datasetState.metadataError) throw datasetState.metadataError;
      return datasetState.metadata;
    },
    fetchDatasetFiles: async () => {
      if (datasetState.filesError) throw datasetState.filesError;
      return { files: datasetState.files, nextPageToken: null };
    },
  };
});

const validSession: SessionData = {
  token: "tok",
  publicKey: { key: "PUBKEY", pemChecksum: "pem123" },
  subject: "alice",
};

// Mint a selection token the same way POST .../download-selection does.
async function mintSelection(
  fileIds: string[],
  opts: { subject?: string; files?: MockFile[] } = {},
) {
  return createSelectionToken({
    subject: opts.subject ?? "alice",
    datasetId: "ds1",
    sortedFiles: sortTarFiles(opts.files ?? datasetState.files),
    selected: new Set(fileIds),
  });
}

const F1: MockFile = {
  fileId: "f1",
  filePath: "a/sample1.cram.c4gh",
  size: 10,
  decryptedSize: 5,
  checksums: [],
  downloadUrl: "",
};
const F2: MockFile = {
  fileId: "f2",
  filePath: "b/sample2.cram.c4gh",
  size: 20,
  decryptedSize: 10,
  checksums: [],
  downloadUrl: "",
};

const F1_HEADER = new Uint8Array([1, 2, 3, 4]);
const F1_CONTENT = new Uint8Array(10).map((_, i) => 10 + i);
const F2_HEADER = new Uint8Array([5, 6, 7, 8, 9]);
const F2_CONTENT = new Uint8Array(20).map((_, i) => 50 + i);

// Per file the layout is: ustar(512) + c4ghHeader + content + pad → 1024 each.
// Two files + 1024-byte trailer = 3072.
const TRAILER_START = 2048;
const TOTAL = 3072;

async function readChunks(stream: ReadableStream<Uint8Array> | null) {
  if (!stream) return [];
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return chunks;
}

function defaultUpstream(
  url: string,
  method: string,
  range: string | null = null,
): Response {
  function rangeSlice(buf: Uint8Array) {
    if (!range) return new Response(new Uint8Array(buf), { status: 200 });
    const m = range.match(/^bytes=(\d+)-(\d+)$/);
    if (!m) return new Response("bad range", { status: 400 });
    const s = parseInt(m[1], 10);
    const e = parseInt(m[2], 10);
    return new Response(new Uint8Array(buf.subarray(s, e + 1)), {
      status: 206,
    });
  }
  if (url.endsWith("/files/f1/header") && method === "GET")
    return new Response(F1_HEADER, {
      status: 200,
      headers: { "content-length": String(F1_HEADER.length) },
    });
  if (url.endsWith("/files/f2/header") && method === "GET")
    return new Response(F2_HEADER, {
      status: 200,
      headers: { "content-length": String(F2_HEADER.length) },
    });
  if (url.endsWith("/files/f1/content") && method === "HEAD")
    return new Response(null, {
      status: 200,
      headers: { "content-length": String(F1_CONTENT.length) },
    });
  if (url.endsWith("/files/f2/content") && method === "HEAD")
    return new Response(null, {
      status: 200,
      headers: { "content-length": String(F2_CONTENT.length) },
    });
  if (url.endsWith("/files/f1/content") && method === "GET")
    return rangeSlice(F1_CONTENT);
  if (url.endsWith("/files/f2/content") && method === "GET")
    return rangeSlice(F2_CONTENT);
  return new Response("unmocked " + url, { status: 500 });
}

function installDefaultFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const method = (init?.method || "GET").toUpperCase();
    const range = new Headers(init?.headers).get("range");
    return Promise.resolve(defaultUpstream(url, method, range));
  });
}

function makeReq(opts: { fileIds?: string; selection?: string } = {}) {
  const url = new URL("http://localhost/api/datasets/ds1/download.tar");
  if (opts.fileIds !== undefined) url.searchParams.set("fileIds", opts.fileIds);
  if (opts.selection !== undefined)
    url.searchParams.set("selection", opts.selection);
  return {
    req: new NextRequest(url),
    params: Promise.resolve({ datasetId: "ds1" }),
  };
}

async function readAll(stream: ReadableStream<Uint8Array> | null) {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const total = chunks.reduce((a, c) => a + c.byteLength, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

function readOctal(buf: Uint8Array, offset: number, len: number): number {
  let end = offset + len;
  for (let i = offset; i < offset + len; i++) {
    if (buf[i] === 0 || buf[i] === 0x20) {
      end = i;
      break;
    }
  }
  return parseInt(
    new TextDecoder().decode(buf.subarray(offset, end)) || "0",
    8,
  );
}

describe("GET /api/datasets/[datasetId]/download.tar", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sessionState.current = null;
    datasetState.metadataError = null;
    datasetState.filesError = null;
    datasetState.files = [F1, F2];
  });
  afterEach(() => vi.restoreAllMocks());

  // --- Auth / input validation (no upstream fetch happens) ---

  test("redirects to /userinfo when no session", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(307);
    expect(resp.headers.get("location")).toMatch(/\/userinfo$/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("redirects to /userinfo when HEAD has no session", async () => {
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const resp = await HEAD(new NextRequest(url), {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(307);
    expect(resp.headers.get("location")).toMatch(/\/userinfo$/);
  });

  test("400 when session has no public key", async () => {
    sessionState.current = { token: "tok", publicKey: null };
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(400);
    await expect(resp.json()).resolves.toMatchObject({ status: 400 });
  });

  test("400 when the legacy fileIds query parameter is used", async () => {
    sessionState.current = validSession;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { req, params } = makeReq({ fileIds: "f1,f2" });
    const resp = await GET(req, { params });
    expect(resp.status).toBe(400);
    await expect(resp.json()).resolves.toMatchObject({
      error: expect.stringContaining("download-selection"),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("400 when the selection query parameter is empty", async () => {
    sessionState.current = validSession;
    const { req, params } = makeReq({ selection: "" });
    const resp = await GET(req, { params });
    expect(resp.status).toBe(400);
  });

  test("400 when the selection token is not a valid token", async () => {
    sessionState.current = validSession;
    const { req, params } = makeReq({ selection: "garbage" });
    const resp = await GET(req, { params });
    expect(resp.status).toBe(400);
    await expect(resp.json()).resolves.toMatchObject({
      error: expect.stringContaining("invalid"),
    });
  });

  test("403 when the selection token was minted for another user", async () => {
    sessionState.current = validSession;
    const selection = await mintSelection(["f1"], { subject: "mallory" });
    const { req, params } = makeReq({ selection });
    const resp = await GET(req, { params });
    expect(resp.status).toBe(403);
  });

  test("409 when the dataset file list changed after the token was minted", async () => {
    sessionState.current = validSession;
    const selection = await mintSelection(["f1"], { files: [F1] });
    const { req, params } = makeReq({ selection });
    const resp = await GET(req, { params });
    expect(resp.status).toBe(409);
  });

  test("400 when the selection token selects no files", async () => {
    sessionState.current = validSession;
    const selection = await mintSelection([]);
    const { req, params } = makeReq({ selection });
    const resp = await GET(req, { params });
    expect(resp.status).toBe(400);
  });

  test("has no file-count cap for selections or whole datasets", async () => {
    sessionState.current = validSession;
    // Well above the old 200-file URL-driven cap.
    const many: MockFile[] = Array.from({ length: 1500 }, (_, i) => ({
      fileId: `f${i}`,
      filePath: `path/${String(i).padStart(5, "0")}.c4gh`,
      size: 1,
      decryptedSize: 1,
      checksums: [],
      downloadUrl: "",
    }));
    datasetState.files = many;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const method = (init?.method || "GET").toUpperCase();
      // Empty c4gh header + 1 content byte → one 1024-byte entry per file.
      return method === "HEAD"
        ? new Response(null, { headers: { "content-length": "1" } })
        : new Response(new Uint8Array(0));
    });
    const params = Promise.resolve({ datasetId: "ds1" });

    const whole = await HEAD(
      new NextRequest("http://localhost/api/datasets/ds1/download.tar"),
      { params },
    );
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-length")).toBe(
      String(1500 * 1024 + 1024),
    );

    const selection = await mintSelection(
      many.slice(0, 1200).map((f) => f.fileId),
    );
    expect(selection.length).toBeLessThan(1024);
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    url.searchParams.set("selection", selection);
    const picked = await HEAD(new NextRequest(url), { params });
    expect(picked.status).toBe(200);
    expect(picked.headers.get("content-length")).toBe(
      String(1200 * 1024 + 1024),
    );
  });

  test("400 when dataset has no files", async () => {
    sessionState.current = validSession;
    datasetState.files = [];
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(400);
  });

  // --- Pre-stream upstream failures translate cleanly ---

  test("502 when dataset metadata fetch fails before streaming starts", async () => {
    sessionState.current = validSession;
    datasetState.metadataError = new Error("backend down");
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(502);
    await expect(resp.json()).resolves.toMatchObject({
      error: expect.stringContaining("backend down"),
      status: 502,
    });
  });

  test("502 when dataset files fetch fails before streaming starts", async () => {
    sessionState.current = validSession;
    datasetState.filesError = new Error("files unavailable");
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(502);
    await expect(resp.json()).resolves.toMatchObject({ status: 502 });
  });

  // --- Happy path: full archive layout ---

  test("returns 200 with the right response headers", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toBe("application/x-tar");
    expect(resp.headers.get("cache-control")).toBe("no-store");
    expect(resp.headers.get("content-disposition")).toContain(
      'filename="ds1.tar"',
    );
  });

  test("streams a deterministic full archive with c4gh header + content at known offsets", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    const body = await readAll(resp.body);

    expect(body.byteLength).toBe(TOTAL);

    // f1: ustar(0..512) | c4ghHeader(512..516) | content(516..526) | pad(526..1024)
    expect(body.subarray(512, 516)).toEqual(F1_HEADER);
    expect(body.subarray(516, 526)).toEqual(F1_CONTENT);
    expect(body[526]).toBe(0);
    expect(body[1023]).toBe(0);

    // f2: ustar(1024..1536) | c4ghHeader(1536..1541) | content(1541..1561) | pad(1561..2048)
    expect(body.subarray(1536, 1541)).toEqual(F2_HEADER);
    expect(body.subarray(1541, 1561)).toEqual(F2_CONTENT);

    // trailer: 1024 zero bytes
    expect(body.subarray(TRAILER_START)).toEqual(new Uint8Array(1024));
  });

  test("ustar headers carry the correct file path and combined (header+content) size", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    const body = await readAll(resp.body);

    const f1Name = new TextDecoder().decode(
      body.subarray(0, F1.filePath.length),
    );
    expect(f1Name).toBe(F1.filePath);
    expect(readOctal(body, 124, 12)).toBe(F1_HEADER.length + F1_CONTENT.length);

    const f2Name = new TextDecoder().decode(
      body.subarray(1024, 1024 + F2.filePath.length),
    );
    expect(f2Name).toBe(F2.filePath);
    expect(readOctal(body, 1024 + 124, 12)).toBe(
      F2_HEADER.length + F2_CONTENT.length,
    );
  });

  test("ustar mtime is derived from dataset.date", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    const body = await readAll(resp.body);
    const expectedMtime = Math.floor(
      new Date(datasetState.metadata.date).getTime() / 1000,
    );
    expect(readOctal(body, 136, 12)).toBe(expectedMtime);
    expect(readOctal(body, 1024 + 136, 12)).toBe(expectedMtime);
  });

  // --- Determinism & selection ---

  test("entries are emitted in alphabetical order by filePath regardless of upstream order", async () => {
    sessionState.current = validSession;
    datasetState.files = [F2, F1]; // reversed in mock
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    const body = await readAll(resp.body);

    // f1 ("a/...") must precede f2 ("b/...") in the emitted archive.
    expect(body.subarray(512, 516)).toEqual(F1_HEADER);
    expect(body.subarray(1536, 1541)).toEqual(F2_HEADER);
  });

  test("repeated invocations produce byte-identical archives", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const first = await readAll(
      (await GET(makeReq().req, { params: makeReq().params })).body,
    );
    const second = await readAll(
      (await GET(makeReq().req, { params: makeReq().params })).body,
    );
    expect(first).toEqual(second);
  });

  test("selection token filters the archive to a single entry", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq({ selection: await mintSelection(["f2"]) });
    const resp = await GET(req, { params });
    expect(resp.status).toBe(200);

    const body = await readAll(resp.body);
    // single entry (1024) + trailer (1024) = 2048
    expect(body.byteLength).toBe(2048);
    expect(body.subarray(512, 517)).toEqual(F2_HEADER);
    expect(body.subarray(517, 537)).toEqual(F2_CONTENT);
  });

  // --- Outgoing request shape ---

  test("sends the recipient public key only on /header requests", async () => {
    sessionState.current = validSession;
    const spy = installDefaultFetch();
    const { req, params } = makeReq();
    await readAll((await GET(req, { params })).body);

    const calls = spy.mock.calls.map(([input, init]) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      return {
        url,
        method: (init?.method || "GET").toUpperCase(),
        headers: new Headers(init?.headers),
      };
    });

    const headerCalls = calls.filter((c) => c.url.endsWith("/header"));
    expect(headerCalls.length).toBeGreaterThan(0);
    for (const c of headerCalls) {
      expect(c.headers.get("authorization")).toBe("Bearer tok");
      expect(c.headers.get("x-c4gh-public-key")).toBe("PUBKEY");
    }

    const contentCalls = calls.filter((c) => c.url.endsWith("/content"));
    expect(contentCalls.length).toBeGreaterThan(0);
    for (const c of contentCalls) {
      expect(c.headers.get("authorization")).toBe("Bearer tok");
      expect(c.headers.get("x-c4gh-public-key")).toBeNull();
    }
  });

  // --- Content-Length (advertised total) -----------------------------------

  test("advertises Content-Length equal to the full archive size", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.headers.get("content-length")).toBe(String(TOTAL));

    // And the body actually delivers that many bytes.
    const body = await readAll(resp.body);
    expect(body.byteLength).toBe(TOTAL);
  });

  test("Content-Length adjusts to the selection", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq({ selection: await mintSelection(["f2"]) });
    const resp = await GET(req, { params });
    // single entry (1024) + trailer (1024) = 2048
    expect(resp.headers.get("content-length")).toBe("2048");
  });

  // --- Preflight surfaces real upstream status, not a blanket 502 ----------

  test("forwards the upstream status when /header GET fails during preflight", async () => {
    sessionState.current = validSession;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      const method = (init?.method || "GET").toUpperCase();

      if (url.endsWith("/files/f1/header") && method === "GET") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              title: "Forbidden",
              status: 403,
              detail: "No access to this file.",
            }),
            {
              status: 403,
              headers: { "content-type": "application/problem+json" },
            },
          ),
        );
      }
      // everything else: default behaviour
      return Promise.resolve(defaultUpstream(url, method));
    });

    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(403);
    await expect(resp.json()).resolves.toMatchObject({
      error: "No access to this file.",
      status: 403,
    });
  });

  test("forwards the upstream status when /content HEAD fails during preflight", async () => {
    sessionState.current = validSession;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      const method = (init?.method || "GET").toUpperCase();

      if (url.endsWith("/files/f2/content") && method === "HEAD") {
        return Promise.resolve(new Response("nope", { status: 500 }));
      }
      return Promise.resolve(defaultUpstream(url, method));
    });

    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(500);
    await expect(resp.json()).resolves.toMatchObject({ status: 500 });
  });

  test("502 when the preflight fetch itself rejects (network failure)", async () => {
    sessionState.current = validSession;
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"));
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(502);
    await expect(resp.json()).resolves.toMatchObject({
      error: expect.stringContaining("ECONNREFUSED"),
      status: 502,
    });
  });

  // --- Mid-stream content shortfall is treated as a failure ----------------

  test("aborts the stream when /content delivers fewer bytes than HEAD advertised", async () => {
    sessionState.current = validSession;
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      const method = (init?.method || "GET").toUpperCase();

      // /content HEAD claims F1_CONTENT.length, but the GET delivers half.
      if (url.endsWith("/files/f1/content") && method === "GET") {
        return Promise.resolve(
          new Response(F1_CONTENT.subarray(0, F1_CONTENT.length / 2), {
            status: 200,
          }),
        );
      }
      return Promise.resolve(defaultUpstream(url, method));
    });

    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    // Status/headers already flushed when the mismatch was detected.
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-length")).toBe(String(TOTAL));
    // …but the stream is torn down, so the consumer sees an error.
    await expect(readAll(resp.body)).rejects.toThrow();

    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("tar:ds1:stream error"),
      expect.any(Error),
    );
  });

  test("aborts preflight upstream fetches when the client disconnects", async () => {
    sessionState.current = validSession;

    const ac = new AbortController();
    const seenSignals: AbortSignal[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (init?.signal) seenSignals.push(init.signal);

      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (!signal) return; // never resolves; we want this to fail loudly if it ever happens
        const onAbort = () => {
          const err = new Error("aborted") as Error & { name: string };
          err.name = "AbortError";
          reject(err);
        };
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      });
    });

    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const req = new NextRequest(url, { signal: ac.signal });
    const params = Promise.resolve({ datasetId: "ds1" });

    const pending = GET(req, { params });
    ac.abort();

    const resp = await pending;
    expect(resp.status).toBe(400);

    // At least one upstream fetch was made and every one of them
    // received a signal that aborts when the client request aborts.
    expect(seenSignals.length).toBeGreaterThan(0);
    for (const s of seenSignals) {
      expect(s).toBeInstanceOf(AbortSignal);
      expect(s.aborted).toBe(true);
    }
  });

  // new ETag behavior for resume support
  test("returns an ETag bound to the recipient key", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.headers.get("etag")).toMatch(/^".+"$/);
    expect(resp.headers.get("accept-ranges")).toBe("bytes");
  });

  test("ETag is stable across preflights for the same recipient + selection", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const r1 = await GET(makeReq().req, { params: makeReq().params });
    const r2 = await GET(makeReq().req, { params: makeReq().params });
    expect(r1.headers.get("etag")).toBe(r2.headers.get("etag"));
  });

  test("ETag changes when the recipient public key changes", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const r1 = await GET(makeReq().req, { params: makeReq().params });
    sessionState.current = {
      token: "tok",
      publicKey: { key: "OTHER", pemChecksum: "different-pem" },
    };
    const r2 = await GET(makeReq().req, { params: makeReq().params });
    expect(r1.headers.get("etag")).not.toBe(r2.headers.get("etag"));
  });

  // HEAD and Range tests for resume support
  test("HEAD returns total size and tar headers, no body", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const resp = await HEAD(new NextRequest(url), {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-length")).toBe(String(TOTAL));
    expect(resp.headers.get("accept-ranges")).toBe("bytes");
    expect(resp.headers.get("etag")).toMatch(/^".+"$/);
    expect(resp.headers.get("content-type")).toBe("application/x-tar");
    expect((await readAll(resp.body)).byteLength).toBe(0);
  });

  test("Range strictly inside f2 content returns 206 with translated bytes", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const start = 1541 + 5;
    const end = 1541 + 9;
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const req = new NextRequest(url, {
      headers: { range: `bytes=${start}-${end}` },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(206);
    expect(resp.headers.get("content-range")).toBe(
      `bytes ${start}-${end}/${TOTAL}`,
    );
    expect(await readAll(resp.body)).toEqual(F2_CONTENT.subarray(5, 10));
  });

  test("Range spanning f1 padding + f2 ustar header stitches static regions", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const req = new NextRequest(url, { headers: { range: "bytes=1021-1027" } });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(206);
    const body = await readAll(resp.body);
    expect(body.byteLength).toBe(7);
    expect(body.subarray(0, 3)).toEqual(new Uint8Array(3));
    expect(new TextDecoder().decode(body.subarray(3))).toBe("b/sa");
  });

  test("Open-ended range starting in the trailer returns trailer zeros", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const req = new NextRequest(url, { headers: { range: "bytes=2048-" } });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(206);
    expect(await readAll(resp.body)).toEqual(new Uint8Array(1024));
  });

  test("Range past end → 416 with Content-Range total", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const req = new NextRequest(url, {
      headers: { range: `bytes=${TOTAL + 10}-` },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(416);
    expect(resp.headers.get("content-range")).toBe(`bytes */${TOTAL}`);
  });

  test("If-Range mismatch → ignore Range, return 200 full archive", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const req = new NextRequest(url, {
      headers: { range: "bytes=1024-1123", "if-range": '"stale-tar-etag"' },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-length")).toBe(String(TOTAL));
    expect(resp.headers.get("content-range")).toBeNull();
  });

  // Refuse ranges that start in the middle of a c4gh header
  test("Range whose start lands inside entry 1's c4gh header → 200 full archive", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const req = new NextRequest(url, { headers: { range: "bytes=513-700" } });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-range")).toBeNull();
    expect((await readAll(resp.body)).byteLength).toBe(TOTAL);
  });

  test("Range starting at the first byte of content (just past a c4gh header) → 206", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const req = new NextRequest(url, { headers: { range: "bytes=1541-1560" } });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(206);
    expect(resp.headers.get("content-range")).toBe(`bytes 1541-1560/${TOTAL}`);
    expect(await readAll(resp.body)).toEqual(F2_CONTENT);
  });

  // Always emit a c4gh header together with the following bytes, never terminate a chunk on header bytes alone.
  test("emits each c4gh header together with following bytes (atomic)", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    const chunks = await readChunks(resp.body);

    // Walk chunks and compute their absolute [start, end) ranges.
    type Span = { start: number; end: number };
    const spans: Span[] = [];
    let offset = 0;
    for (const c of chunks) {
      spans.push({ start: offset, end: offset + c.byteLength });
      offset += c.byteLength;
    }

    function chunkContaining(byte: number): Span {
      const span = spans.find((s) => s.start <= byte && byte < s.end);
      if (!span) throw new Error(`No chunk contains byte ${byte}`);
      return span;
    }

    // Property: any chunk containing a c4gh-header byte must also contain
    // the first byte of the following region. The body covers two c4gh
    // header regions, each followed by a content region.
    const c4ghHeaders = [
      { start: 512, end: 516, firstByteAfter: 516 }, // f1: 4 bytes header, then content
      { start: 1536, end: 1541, firstByteAfter: 1541 }, // f2: 5 bytes header, then content
    ];

    for (const h of c4ghHeaders) {
      for (let b = h.start; b < h.end; b++) {
        const span = chunkContaining(b);
        expect(span.end).toBeGreaterThan(h.firstByteAfter);
      }
    }
  });

  // Good to have tests.

  // Scenario where backend API misbehaves. But we can only defend against backend API
  // returning more bytes than asked for, not fewer.
  test("clamps upstream content when upstream returns more bytes than asked for", async () => {
    sessionState.current = validSession;

    // Override the default mock: upstream honours the Range's start position
    // but returns trailing bytes beyond the requested end.
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      const method = (init?.method || "GET").toUpperCase();
      const range = new Headers(init?.headers).get("range");

      if (url.endsWith("/files/f2/content") && method === "GET" && range) {
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        if (m) {
          const s = parseInt(m[1], 10);
          // Return from `s` to the end of the content body, regardless of the
          // requested end. This simulates an upstream that honours the start
          // of the range but doesn't bother trimming the tail.
          return Promise.resolve(
            new Response(new Uint8Array(F2_CONTENT.subarray(s)), {
              status: 206,
              headers: {
                "content-length": String(F2_CONTENT.length - s),
                "content-range": `bytes ${s}-${F2_CONTENT.length - 1}/${F2_CONTENT.length}`,
              },
            }),
          );
        }
      }
      return Promise.resolve(defaultUpstream(url, method, range));
    });

    // Ask for a 5-byte slice strictly inside f2 content.
    const start = 1541 + 5;
    const end = 1541 + 9;
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const req = new NextRequest(url, {
      headers: { range: `bytes=${start}-${end}` },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });

    expect(resp.status).toBe(206);
    expect(resp.headers.get("content-length")).toBe("5");
    expect(resp.headers.get("content-range")).toBe(
      `bytes ${start}-${end}/${TOTAL}`,
    );

    const body = await readAll(resp.body);
    // The 5 bytes the client asked for.
    expect(body).toEqual(F2_CONTENT.subarray(5, 10));
    expect(body.byteLength).toBe(5);
  });

  test("Range ending inside a c4gh header flushes pending at end-of-loop", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    // bytes=511-515: 1 byte from the tail of f1's ustar block + 4 bytes of
    // f1's c4gh-header. The header bytes go into `pending` and the loop exits
    // at pos=516 with no further region to coalesce with. The final
    // `if (pending) yield pending;` is what delivers them.
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const req = new NextRequest(url, { headers: { range: "bytes=511-515" } });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(206);
    expect(resp.headers.get("content-length")).toBe("5");
    expect(resp.headers.get("content-range")).toBe(`bytes 511-515/${TOTAL}`);

    const body = await readAll(resp.body);
    expect(body.byteLength).toBe(5);
    // First byte: ustar tail (zero-padded field).
    expect(body[0]).toBe(0);
    // Remaining 4 bytes: f1's c4gh-header verbatim.
    expect(body.subarray(1)).toEqual(F1_HEADER);
  });

  test("HEAD with Range returns 206 + Content-Range, no body", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const start = 1541 + 5;
    const end = 1541 + 9;
    const resp = await HEAD(
      new NextRequest(url, { headers: { range: `bytes=${start}-${end}` } }),
      { params: Promise.resolve({ datasetId: "ds1" }) },
    );
    expect(resp.status).toBe(206);
    expect(resp.headers.get("content-length")).toBe("5");
    expect(resp.headers.get("content-range")).toBe(
      `bytes ${start}-${end}/${TOTAL}`,
    );
    expect(resp.headers.get("etag")).toMatch(/^".+"$/);
    expect(resp.headers.get("accept-ranges")).toBe("bytes");
    // No body — same Content-Length but zero bytes delivered.
    expect((await readAll(resp.body)).byteLength).toBe(0);
  });

  test("HEAD with unsatisfiable Range returns 416", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const resp = await HEAD(
      new NextRequest(url, { headers: { range: `bytes=${TOTAL + 10}-` } }),
      { params: Promise.resolve({ datasetId: "ds1" }) },
    );
    expect(resp.status).toBe(416);
    expect(resp.headers.get("content-range")).toBe(`bytes */${TOTAL}`);
  });

  test("If-Range with a weak validator falls back to 200 even if the body matches", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    // Get the current strong ETag.
    const r0 = await GET(makeReq().req, { params: makeReq().params });
    const strongEtag = r0.headers.get("etag")!;
    await readAll(r0.body);

    // Replay the same ETag value but as a weak validator.
    const weakEtag = `W/${strongEtag}`;
    const url = new URL("http://localhost/api/datasets/ds1/download.tar");
    const req = new NextRequest(url, {
      headers: { range: "bytes=1541-1560", "if-range": weakEtag },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    // Weak validator: per spec, refuse the Range. Fall back to a full 200.
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-length")).toBe(String(TOTAL));
    expect(resp.headers.get("content-range")).toBeNull();
  });
});
