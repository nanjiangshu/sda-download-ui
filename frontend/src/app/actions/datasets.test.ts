import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import {
  fetchDatasets,
  fetchDatasetMetadata,
  fetchDatasetFiles,
} from "./datasets";
import { testConfig } from "@/test/testConfig";

/**
 * Unit tests for the dataset fetch functions in datasets.ts.
 *
 * These tests mock global fetch to verify that each function:
 * - sends the request to the correct endpoint
 * - includes the expected Authorization header and cache option
 * - returns parsed JSON on successful responses
 * - throws the expected error on non-OK HTTP responses
 * - propagates fetch/network errors
 *
 * The goal is to test the request/response logic in isolation,
 * without depending on a running backend.
 */

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sdaBaseUrl = testConfig.sdaBaseUrl;

vi.mock(import("next/server"), () => {
  return {
    connection: async () => {},
  };
});

vi.mock(import("server-only"), () => {
  return {};
});

vi.mock(import("../lib/config"), () => {
  return {
    getConfig: async () => testConfig,
  };
});

describe("datasets API functions", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each([
    {
      name: "fetchDatasets returns parsed JSON on success",
      call: () => fetchDatasets("my-token"),
      mockData: { datasets: ["ds1", "ds2"] },
      expectedUrl: `${sdaBaseUrl}/datasets`,
    },
    {
      name: "fetchDatasetMetadata returns parsed JSON on success",
      call: () => fetchDatasetMetadata("my-token", "ds1"),
      mockData: {
        datasetId: "ds1",
        date: "2026-04-23",
        files: 10,
      },
      expectedUrl: `${sdaBaseUrl}/datasets/ds1`,
    },
    {
      name: "fetchDatasetFiles returns parsed JSON on success",
      call: () => fetchDatasetFiles("my-token", "ds1"),
      mockData: {
        files: [
          {
            fileId: "file1",
            filePath: "/path/to/file1",
            size: 123,
            decryptedSize: 456,
            checksums: [{ type: "md5", checksum: "abc123" }],
            downloadUrl: "http://example.com/file1",
          },
        ],
      },
      expectedUrl: `${sdaBaseUrl}/datasets/ds1/files`,
    },
  ])("$name", async ({ call, mockData, expectedUrl }) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse(mockData));

    const result = await call();

    expect(globalThis.fetch).toHaveBeenCalledWith(expectedUrl, {
      headers: {
        Authorization: "Bearer my-token",
      },
      cache: "no-store",
    });

    expect(result).toEqual(mockData);
  });

  test.each([
    {
      name: "fetchDatasets throws on non-ok response",
      call: () => fetchDatasets("my-token"),
      status: 500,
      body: "Internal Server Error",
      expectedMessage: "Failed to fetch datasets: 500",
    },
    {
      name: "fetchDatasetMetadata throws on non-ok response",
      call: () => fetchDatasetMetadata("my-token", "ds1"),
      status: 404,
      body: "Not Found",
      expectedMessage: "Failed to fetch dataset metadata: 404",
    },
    {
      name: "fetchDatasetFiles throws on non-ok response",
      call: () => fetchDatasetFiles("my-token", "ds1"),
      status: 403,
      body: "Forbidden",
      expectedMessage: "Failed to fetch dataset files: 403",
    },
  ])("$name", async ({ call, status, body, expectedMessage }) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(body, { status }),
    );

    await expect(call()).rejects.toThrow(expectedMessage);
  });

  test.each([
    {
      name: "fetchDatasets rejects if fetch itself fails",
      call: () => fetchDatasets("my-token"),
      expectedMessage: "Network error",
    },
    {
      name: "fetchDatasetMetadata rejects if fetch itself fails",
      call: () => fetchDatasetMetadata("my-token", "ds1"),
      expectedMessage: "Network error",
    },
    {
      name: "fetchDatasetFiles rejects if fetch itself fails",
      call: () => fetchDatasetFiles("my-token", "ds1"),
      expectedMessage: "Network error",
    },
  ])("$name", async ({ call, expectedMessage }) => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(expectedMessage));

    await expect(call()).rejects.toThrow(expectedMessage);
  });
});

describe("fetchDatasetMetadata access expiry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const baseMetadata = {
    datasetId: "ds1",
    date: "2026-04-23T10:00:00Z",
    files: 10,
    size: 1024,
  };

  test("keeps a valid accessExpiresAt from the backend", async () => {
    const mockData = {
      ...baseMetadata,
      accessExpiresAt: "2027-01-31T23:59:59Z",
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse(mockData));

    await expect(fetchDatasetMetadata("my-token", "ds1")).resolves.toEqual(
      mockData,
    );
  });

  test.each([
    { name: "a non-date string", accessExpiresAt: "next tuesday" },
    { name: "a unix timestamp", accessExpiresAt: 1798761599 },
    { name: "null", accessExpiresAt: null },
  ])(
    "drops an invalid accessExpiresAt ($name) instead of failing",
    async ({ accessExpiresAt }) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        jsonResponse({ ...baseMetadata, accessExpiresAt }),
      );

      const result = await fetchDatasetMetadata("my-token", "ds1");

      expect(result).toEqual(baseMetadata);
      expect(result).not.toHaveProperty("accessExpiresAt");
    },
  );
});
