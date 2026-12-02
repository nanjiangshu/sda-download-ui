import { describe, expect, test } from "vitest";
import {
  DEFAULT_DOWNLOAD_FLUSH_POLICY,
  getDownloadFlushDelay,
  shouldFlushDownloadSegment,
  type DownloadFlushPolicy,
  type DownloadFlushState,
} from "./fileSystemDownloadFlush";
import {
  FS_DOWNLOAD_FLUSH_INTERVAL_MS,
  FS_DOWNLOAD_FLUSH_MAX_BYTES,
  FS_DOWNLOAD_FLUSH_MIN_BYTES,
} from "@/app/lib/constants";

const POLICY: DownloadFlushPolicy = {
  intervalMs: 1000,
  maxBytes: 100,
  minBytes: 10,
};

function state(overrides: Partial<DownloadFlushState>): DownloadFlushState {
  return {
    bytesSinceFlush: 0,
    msSinceFlush: 0,
    writtenBytes: 50,
    totalBytes: 1000,
    ...overrides,
  };
}

describe("shouldFlushDownloadSegment", () => {
  test("does not flush when nothing was written since the last flush", () => {
    expect(
      shouldFlushDownloadSegment(
        state({ bytesSinceFlush: 0, msSinceFlush: 60_000 }),
        POLICY,
      ),
    ).toBe(false);
  });

  test("flushes on the size threshold regardless of time", () => {
    expect(
      shouldFlushDownloadSegment(
        state({ bytesSinceFlush: 100, msSinceFlush: 0 }),
        POLICY,
      ),
    ).toBe(true);
    expect(
      shouldFlushDownloadSegment(
        state({ bytesSinceFlush: 99, msSinceFlush: 0 }),
        POLICY,
      ),
    ).toBe(false);
  });

  test("flushes on the time interval when enough bytes are pending", () => {
    expect(
      shouldFlushDownloadSegment(
        state({ bytesSinceFlush: 10, msSinceFlush: 1000 }),
        POLICY,
      ),
    ).toBe(true);
    expect(
      shouldFlushDownloadSegment(
        state({ bytesSinceFlush: 10, msSinceFlush: 999 }),
        POLICY,
      ),
    ).toBe(false);
  });

  test("does not flush tiny segments on the time interval", () => {
    expect(
      shouldFlushDownloadSegment(
        state({ bytesSinceFlush: 9, msSinceFlush: 60_000 }),
        POLICY,
      ),
    ).toBe(false);
  });

  test("never flushes once the whole file has been written", () => {
    expect(
      shouldFlushDownloadSegment(
        state({
          bytesSinceFlush: 500,
          msSinceFlush: 60_000,
          writtenBytes: 1000,
          totalBytes: 1000,
        }),
        POLICY,
      ),
    ).toBe(false);
  });
});

describe("getDownloadFlushDelay", () => {
  test("returns null when too few bytes are pending", () => {
    expect(
      getDownloadFlushDelay(state({ bytesSinceFlush: 9 }), POLICY),
    ).toBeNull();
    expect(
      getDownloadFlushDelay(state({ bytesSinceFlush: 0 }), {
        ...POLICY,
        minBytes: 0,
      }),
    ).toBeNull();
  });

  test("returns null when the file is complete", () => {
    expect(
      getDownloadFlushDelay(
        state({ bytesSinceFlush: 50, writtenBytes: 1000 }),
        POLICY,
      ),
    ).toBeNull();
  });

  test("returns the remaining time until the interval elapses", () => {
    expect(
      getDownloadFlushDelay(
        state({ bytesSinceFlush: 10, msSinceFlush: 300 }),
        POLICY,
      ),
    ).toBe(700);
    expect(
      getDownloadFlushDelay(
        state({ bytesSinceFlush: 10, msSinceFlush: 5000 }),
        POLICY,
      ),
    ).toBe(0);
  });

  test("a due timer is consistent with shouldFlushDownloadSegment", () => {
    // After waiting the returned delay with no new data, a flush must be decided,
    // otherwise the download loop would re-arm a zero timer forever.
    for (const pending of [10, 50, 99]) {
      for (const elapsed of [0, 400, 999, 1000, 4000]) {
        const s = state({ bytesSinceFlush: pending, msSinceFlush: elapsed });
        const delay = getDownloadFlushDelay(s, POLICY);
        expect(delay).not.toBeNull();
        expect(
          shouldFlushDownloadSegment(
            { ...s, msSinceFlush: elapsed + (delay as number) },
            POLICY,
          ),
        ).toBe(true);
      }
    }
  });
});

describe("default policy", () => {
  test("uses the named constants", () => {
    expect(DEFAULT_DOWNLOAD_FLUSH_POLICY).toEqual({
      intervalMs: FS_DOWNLOAD_FLUSH_INTERVAL_MS,
      maxBytes: FS_DOWNLOAD_FLUSH_MAX_BYTES,
      minBytes: FS_DOWNLOAD_FLUSH_MIN_BYTES,
    });
  });

  test("limits are sane relative to each other", () => {
    expect(FS_DOWNLOAD_FLUSH_INTERVAL_MS).toBeGreaterThan(0);
    expect(FS_DOWNLOAD_FLUSH_MIN_BYTES).toBeGreaterThan(0);
    expect(FS_DOWNLOAD_FLUSH_MAX_BYTES).toBeGreaterThan(
      FS_DOWNLOAD_FLUSH_MIN_BYTES,
    );
  });
});
