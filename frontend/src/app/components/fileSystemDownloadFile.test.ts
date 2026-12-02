import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { downloadFileToDirectory } from "./fileSystemDownloadFile";
import type { DownloadFlushPolicy } from "./fileSystemDownloadFlush";
import type { DownloadMetadata } from "./fileSystemDownloadMetadata";
import { getSegmentFileName } from "./fileSystemDownloadSegments";
import { FakeDirectory } from "./fakeFileSystemAccess.testutil";

const FILE = { fileId: "file-1", filePath: "f.c4gh", size: 10 };
const CONTENT = "0123456789";
const ETAG = '"etag-1"';

// Small limits so that the tests exercise flushing with a few bytes.
const POLICY: DownloadFlushPolicy = {
  intervalMs: 1000,
  maxBytes: 4,
  minBytes: 1,
};
const NO_SIZE_FLUSH: DownloadFlushPolicy = { ...POLICY, maxBytes: 1_000_000 };

const encode = (text: string) => new TextEncoder().encode(text);

function emptyMetadata(): DownloadMetadata {
  return { version: 1, files: {} };
}

// A response body whose chunks are pushed by the test.
function controlledBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return { stream, controller };
}

function bodyOf(chunks: string[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encode(chunk));
      controller.close();
    },
  });
}

function fullResponse(body: ReadableStream<Uint8Array>, etag = ETAG) {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(CONTENT.length),
      etag,
    },
  });
}

function partialResponse(start: number) {
  return new Response(bodyOf([CONTENT.slice(start)]), {
    status: 206,
    headers: {
      "content-type": "application/octet-stream",
      "content-range": `bytes ${start}-${CONTENT.length - 1}/${CONTENT.length}`,
      etag: ETAG,
    },
  });
}

function setup() {
  const dir = new FakeDirectory();
  const metadata = emptyMetadata();
  const saves: DownloadMetadata[] = [];
  const saveMetadata = vi.fn(async () => {
    saves.push(structuredClone(metadata));
  });
  return { dir, metadata, saves, saveMetadata };
}

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function segmentNames(dir: FakeDirectory) {
  return [...dir.files.keys()].filter((name) => name.includes(".sda-part-"));
}

describe("downloadFileToDirectory", () => {
  test("a file that completes before any flush is written once, directly", async () => {
    const { dir, metadata, saves, saveMetadata } = setup();
    fetchMock.mockResolvedValueOnce(fullResponse(bodyOf(["01234", "56789"])));

    const result = await downloadFileToDirectory(
      FILE,
      dir.asHandle(),
      new AbortController().signal,
      metadata,
      saveMetadata,
      {},
      NO_SIZE_FLUSH,
    );

    expect(result).toEqual({
      resumed: false,
      skipped: false,
      restarted: false,
    });
    expect(dir.text("f.c4gh")).toBe(CONTENT);
    expect(dir.files.get("f.c4gh")!.createWritableCalls).toEqual([
      { keepExistingData: false },
    ]);
    expect(segmentNames(dir)).toEqual([]);
    expect(saves.map((s) => s.files["file-1"].status)).toEqual(["complete"]);
  });

  test("size-based flushes go to segments that are appended at the end", async () => {
    const { dir, metadata, saves, saveMetadata } = setup();
    fetchMock.mockResolvedValueOnce(
      fullResponse(bodyOf(["0123", "4567", "89"])),
    );

    await downloadFileToDirectory(
      FILE,
      dir.asHandle(),
      new AbortController().signal,
      metadata,
      saveMetadata,
      {},
      POLICY,
    );

    expect(dir.text("f.c4gh")).toBe(CONTENT);
    // Written directly up to the first flush, then reopened once to append segments:
    // never a close-and-reopen of the whole file per flush.
    expect(dir.files.get("f.c4gh")!.createWritableCalls).toEqual([
      { keepExistingData: false },
      { keepExistingData: true },
    ]);
    expect(segmentNames(dir)).toEqual([]);
    expect(saves.at(-1)!.files["file-1"]).toMatchObject({
      status: "complete",
      etag: ETAG,
      totalBytes: 10,
    });
  });

  test("a stalled connection is flushed on the time interval and resumes", async () => {
    vi.useFakeTimers();
    const { dir, metadata, saveMetadata } = setup();
    const { stream, controller } = controlledBody();
    fetchMock.mockResolvedValueOnce(fullResponse(stream));

    const download = downloadFileToDirectory(
      FILE,
      dir.asHandle(),
      new AbortController().signal,
      metadata,
      saveMetadata,
      {},
      NO_SIZE_FLUSH,
    );
    const failed = expect(download).rejects.toThrow("network error");

    controller.enqueue(encode("01234"));
    await vi.advanceTimersByTimeAsync(10);
    // Nothing is committed yet: FSA only writes on close().
    expect(dir.text("f.c4gh")).toBe("");

    // No more data arrives; the interval elapses and the bytes are committed.
    await vi.advanceTimersByTimeAsync(POLICY.intervalMs);
    expect(dir.text("f.c4gh")).toBe("01234");
    expect(metadata.files["file-1"]).toMatchObject({
      status: "partial",
      etag: ETAG,
    });

    // More data, then the connection dies: the bytes received are kept as a segment.
    controller.enqueue(encode("567"));
    await vi.advanceTimersByTimeAsync(10);
    controller.error(new TypeError("network error"));
    await failed;

    expect(dir.text(getSegmentFileName("f.c4gh", 5))).toBe("567");

    // Resume: only the missing bytes are requested.
    vi.useRealTimers();
    fetchMock.mockResolvedValueOnce(partialResponse(8));

    const result = await downloadFileToDirectory(
      FILE,
      dir.asHandle(),
      new AbortController().signal,
      metadata,
      saveMetadata,
      {},
      NO_SIZE_FLUSH,
    );

    const headers = new Headers(fetchMock.mock.calls[1][1]!.headers);
    expect(headers.get("range")).toBe("bytes=8-");
    expect(headers.get("if-range")).toBe(ETAG);
    expect(result).toEqual({ resumed: true, skipped: false, restarted: false });
    expect(dir.text("f.c4gh")).toBe(CONTENT);
    expect(segmentNames(dir)).toEqual([]);
    expect(metadata.files["file-1"].status).toBe("complete");
  });

  test("cancelling keeps the bytes written so far", async () => {
    const { dir, metadata, saveMetadata } = setup();
    const abortController = new AbortController();
    const { stream, controller } = controlledBody();
    fetchMock.mockResolvedValueOnce(fullResponse(stream));

    const download = downloadFileToDirectory(
      FILE,
      dir.asHandle(),
      abortController.signal,
      metadata,
      saveMetadata,
      {},
      NO_SIZE_FLUSH,
    );
    const failed = expect(download).rejects.toThrow();

    controller.enqueue(encode("012"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.error(new DOMException("aborted", "AbortError"));
    await failed;

    expect(dir.text("f.c4gh")).toBe("012");
    expect(metadata.files["file-1"]).toMatchObject({
      status: "partial",
      etag: ETAG,
    });
  });

  test("finishes locally when all bytes were received but not yet appended", async () => {
    const { dir, metadata, saveMetadata } = setup();
    dir.put("f.c4gh", "0123");
    dir.put(getSegmentFileName("f.c4gh", 4), "4567");
    dir.put(getSegmentFileName("f.c4gh", 8), "89");
    metadata.files["file-1"] = {
      fileId: "file-1",
      filePath: "f.c4gh",
      etag: ETAG,
      totalBytes: 10,
      status: "partial",
      updatedAt: 0,
    };

    const result = await downloadFileToDirectory(
      FILE,
      dir.asHandle(),
      new AbortController().signal,
      metadata,
      saveMetadata,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.resumed).toBe(true);
    expect(dir.text("f.c4gh")).toBe(CONTENT);
    expect(segmentNames(dir)).toEqual([]);
    expect(metadata.files["file-1"].status).toBe("complete");
  });

  test("a restart from byte zero discards old segments", async () => {
    const { dir, metadata, saveMetadata } = setup();
    dir.put("f.c4gh", "abcd");
    dir.put(getSegmentFileName("f.c4gh", 4), "efg");
    dir.put(getSegmentFileName("f.c4gh", 99), "stale");
    metadata.files["file-1"] = {
      fileId: "file-1",
      filePath: "f.c4gh",
      etag: '"old-etag"',
      totalBytes: 10,
      status: "partial",
      updatedAt: 0,
    };
    // The ETag no longer matches (for example a new c4gh key): full 200 response.
    fetchMock.mockResolvedValueOnce(fullResponse(bodyOf([CONTENT])));

    const result = await downloadFileToDirectory(
      FILE,
      dir.asHandle(),
      new AbortController().signal,
      metadata,
      saveMetadata,
      {},
      NO_SIZE_FLUSH,
    );

    const headers = new Headers(fetchMock.mock.calls[0][1]!.headers);
    expect(headers.get("range")).toBe("bytes=7-");
    expect(result.restarted).toBe(true);
    expect(dir.text("f.c4gh")).toBe(CONTENT);
    expect(segmentNames(dir)).toEqual([]);
    expect(metadata.files["file-1"]).toMatchObject({
      status: "complete",
      etag: ETAG,
    });
  });

  test("skips a file that is already complete", async () => {
    const { dir, metadata, saveMetadata } = setup();
    dir.put("f.c4gh", CONTENT);
    metadata.files["file-1"] = {
      fileId: "file-1",
      filePath: "f.c4gh",
      etag: ETAG,
      totalBytes: 10,
      status: "complete",
      updatedAt: 0,
    };

    const result = await downloadFileToDirectory(
      FILE,
      dir.asHandle(),
      new AbortController().signal,
      metadata,
      saveMetadata,
    );

    expect(result.skipped).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("refuses to overwrite an unknown local file", async () => {
    const { dir, metadata, saveMetadata } = setup();
    dir.put("f.c4gh", "mine");

    await expect(
      downloadFileToDirectory(
        FILE,
        dir.asHandle(),
        new AbortController().signal,
        metadata,
        saveMetadata,
      ),
    ).rejects.toThrow(/no record of downloading it/);
    expect(dir.text("f.c4gh")).toBe("mine");
  });
});
