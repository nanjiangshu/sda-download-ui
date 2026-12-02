import { describe, expect, test, vi } from "vitest";
import { requestTarSelectionUrl } from "./tarSelectionDownload";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("requestTarSelectionUrl", () => {
  test("POSTs the fileIds as JSON and returns the token URL", async () => {
    const url = "/api/datasets/ds%201/download.tar?selection=tok";
    const fetchMock = vi.fn(async () => jsonResponse({ url, fileCount: 2 }));
    const ids = new Set(Array.from({ length: 5000 }, (_, i) => `f${i}`));

    await expect(
      requestTarSelectionUrl("ds 1", ids, fetchMock as typeof fetch),
    ).resolves.toBe(url);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [target, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(target).toBe("/api/datasets/ds%201/download-selection");
    expect(target).not.toContain("f0");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("content-type")).toBe(
      "application/json",
    );
    expect(JSON.parse(init.body as string).fileIds).toHaveLength(5000);
  });

  test("surfaces the server's error message", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: "No Crypt4GH public key configured." }, 400),
    );
    await expect(
      requestTarSelectionUrl("ds", ["f1"], fetchMock as typeof fetch),
    ).rejects.toThrow("No Crypt4GH public key configured.");
  });

  test("falls back to a generic message for non-JSON errors", async () => {
    const fetchMock = vi.fn(
      async () => new Response("<html>bad gateway</html>", { status: 502 }),
    );
    await expect(
      requestTarSelectionUrl("ds", ["f1"], fetchMock as typeof fetch),
    ).rejects.toThrow("status 502");
  });

  test("reports network failures", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(
      requestTarSelectionUrl("ds", ["f1"], fetchMock as typeof fetch),
    ).rejects.toThrow("Check your connection");
  });

  test("refuses to navigate to a URL outside the app's API", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ url: "https://evil.example/x" }),
    );
    await expect(
      requestTarSelectionUrl("ds", ["f1"], fetchMock as typeof fetch),
    ).rejects.toThrow("Could not prepare");
  });
});
