import { beforeEach, describe, expect, test, vi } from "vitest";
import { NextRequest } from "next/server";
import * as jose from "jose";
import { POST } from "./route";
import type { SessionData } from "@/app/lib/serverToken";
import { resolveSelectionToken, sortTarFiles } from "@/app/lib/selectionToken";

const APP_ORIGIN = "https://download.example.org";

// Mirrors the (non-exported) limit in route.ts; Next.js only allows route
// segment config and HTTP method exports from route files.
const MAX_SELECTION_BODY_BYTES = 16 * 1024 * 1024;

vi.mock(import("server-only"), () => ({}));
vi.mock("@/app/lib/config", () => ({
  getConfig: async () => ({
    sdaBaseUrl: "http://sda.local",
    nextAuthUrl: `${APP_ORIGIN}/`,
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
}));

type MockFile = { fileId: string; filePath: string };
const datasetState: {
  pages: MockFile[][];
  error: Error | null;
  calls: { token: string; datasetId: string }[];
} = { pages: [], error: null, calls: [] };

vi.mock(import("@/app/actions/datasets"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fetchDatasetFiles: async (
      token: string,
      datasetId: string,
      pageToken?: string,
    ) => {
      datasetState.calls.push({ token, datasetId });
      if (datasetState.error) throw datasetState.error;
      const idx = pageToken ? Number(pageToken) : 0;
      return {
        files: datasetState.pages[idx] as never,
        nextPageToken:
          idx + 1 < datasetState.pages.length ? String(idx + 1) : null,
      };
    },
  };
});

const validSession: SessionData = {
  token: "tok",
  publicKey: { key: "PUBKEY", pemChecksum: "pem" },
  subject: "alice",
};

const FILES: MockFile[] = Array.from({ length: 5000 }, (_, i) => ({
  fileId: `EGAF${String(i).padStart(11, "0")}`,
  filePath: `dir/${String(i).padStart(6, "0")}.c4gh`,
}));

function makeReq(
  body: unknown,
  headers: Record<string, string | null> = {},
): [NextRequest, { params: Promise<{ datasetId: string }> }] {
  const h = new Headers({
    "content-type": "application/json",
    origin: APP_ORIGIN,
    "sec-fetch-site": "same-origin",
  });
  for (const [k, v] of Object.entries(headers)) {
    if (v === null) h.delete(k);
    else h.set(k, v);
  }
  return [
    new NextRequest(
      `http://internal:3000/api/datasets/ds1/download-selection`,
      {
        method: "POST",
        headers: h,
        body: typeof body === "string" ? body : JSON.stringify(body),
      },
    ),
    { params: Promise.resolve({ datasetId: "ds1" }) },
  ];
}

describe("POST /api/datasets/[datasetId]/download-selection", () => {
  beforeEach(() => {
    sessionState.current = validSession;
    datasetState.pages = [FILES.slice(0, 2500), FILES.slice(2500)];
    datasetState.error = null;
    datasetState.calls = [];
  });

  test("mints a token for thousands of files without putting fileIds in the URL", async () => {
    const picked = FILES.slice(100, 4100).map((f) => f.fileId);
    const resp = await POST(...makeReq({ fileIds: picked }));
    expect(resp.status).toBe(200);
    expect(resp.headers.get("cache-control")).toBe("no-store");
    const body = await resp.json();
    expect(body.fileCount).toBe(4000);

    const url = new URL(body.url, APP_ORIGIN);
    expect(url.pathname).toBe("/api/datasets/ds1/download.tar");
    expect([...url.searchParams.keys()]).toEqual(["selection"]);
    expect(body.url.length).toBeLessThan(1024);
    expect(body.url).not.toContain(picked[0]);

    const resolved = await resolveSelectionToken({
      token: url.searchParams.get("selection")!,
      subject: "alice",
      datasetId: "ds1",
      sortedFiles: sortTarFiles(FILES),
    });
    expect(resolved.map((f) => f.fileId)).toEqual(picked);
    expect(jose.decodeJwt(url.searchParams.get("selection")!).sub).toBe(
      "alice",
    );
  });

  test("validates the selection with the user's own backend token", async () => {
    await POST(...makeReq({ fileIds: [FILES[0].fileId] }));
    expect(datasetState.calls).toEqual([
      { token: "tok", datasetId: "ds1" },
      { token: "tok", datasetId: "ds1" },
    ]);
  });

  test.each([
    ["a foreign Origin", { origin: "https://evil.example" }],
    ["a missing Origin", { origin: null }],
    ["Sec-Fetch-Site: cross-site", { "sec-fetch-site": "cross-site" }],
    ["Sec-Fetch-Site: same-site", { "sec-fetch-site": "same-site" }],
  ])("403 for %s (CSRF)", async (_label, headers) => {
    const resp = await POST(
      ...makeReq({ fileIds: [FILES[0].fileId] }, headers),
    );
    expect(resp.status).toBe(403);
    expect(datasetState.calls).toHaveLength(0);
  });

  test("accepts a same-origin request from a browser without Sec-Fetch-Site", async () => {
    const resp = await POST(
      ...makeReq({ fileIds: [FILES[0].fileId] }, { "sec-fetch-site": null }),
    );
    expect(resp.status).toBe(200);
  });

  test("415 for a form-encoded body (what a cross-site <form> could send)", async () => {
    const resp = await POST(
      ...makeReq("fileIds=x", {
        "content-type": "application/x-www-form-urlencoded",
      }),
    );
    expect(resp.status).toBe(415);
  });

  test("401 without a session", async () => {
    sessionState.current = null;
    const resp = await POST(...makeReq({ fileIds: [FILES[0].fileId] }));
    expect(resp.status).toBe(401);
  });

  test("401 when the session has no subject to bind the token to", async () => {
    sessionState.current = { ...validSession, subject: undefined };
    const resp = await POST(...makeReq({ fileIds: [FILES[0].fileId] }));
    expect(resp.status).toBe(401);
  });

  test("400 when no public key is configured", async () => {
    sessionState.current = { ...validSession, publicKey: null };
    const resp = await POST(...makeReq({ fileIds: [FILES[0].fileId] }));
    expect(resp.status).toBe(400);
  });

  test.each([
    ["invalid JSON", "{"],
    ["an empty selection", { fileIds: [] }],
    ["a non-array", { fileIds: "f1" }],
    ["empty ids", { fileIds: [""] }],
    ["extra keys", { fileIds: ["x"], datasetId: "other" }],
  ])("400 for %s", async (_label, body) => {
    const resp = await POST(...makeReq(body));
    expect(resp.status).toBe(400);
  });

  test("400 when some fileIds are not part of the dataset", async () => {
    const resp = await POST(
      ...makeReq({ fileIds: [FILES[0].fileId, "EGAF-other", "EGAF-x"] }),
    );
    expect(resp.status).toBe(400);
    await expect(resp.json()).resolves.toMatchObject({
      error: expect.stringContaining("2 of the selected files"),
    });
  });

  test("413 when the body exceeds the size limit", async () => {
    const resp = await POST(
      ...makeReq(
        { fileIds: ["x".repeat(500)] },
        { "content-length": String(MAX_SELECTION_BODY_BYTES + 1) },
      ),
    );
    expect(resp.status).toBe(413);
  });

  test("502 when the backend cannot list the dataset", async () => {
    datasetState.error = new Error("boom");
    const resp = await POST(...makeReq({ fileIds: [FILES[0].fileId] }));
    expect(resp.status).toBe(502);
  });
});
