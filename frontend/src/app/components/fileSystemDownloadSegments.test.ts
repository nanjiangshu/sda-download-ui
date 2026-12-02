import { describe, expect, test } from "vitest";
import {
  appendDownloadSegments,
  findDownloadSegments,
  getSegmentFileName,
  getSegmentsByteLength,
  removeAllDownloadSegments,
  removeDownloadSegments,
} from "./fileSystemDownloadSegments";
import {
  createFileHandle,
  FakeDirectory,
} from "./fakeFileSystemAccess.testutil";

describe("getSegmentFileName", () => {
  test("is a hidden file named after the target file and offset", () => {
    expect(getSegmentFileName("sample.cram.c4gh", 1048576)).toBe(
      ".sample.cram.c4gh.sda-part-1048576",
    );
  });

  test("keeps long names below the file name length limit", () => {
    const longName = "a".repeat(255);
    const name = getSegmentFileName(longName, 12345678901234);
    expect(name.length).toBeLessThanOrEqual(255);
    expect(name).toMatch(/\.sda-part-12345678901234$/);
  });

  test("distinguishes long names that share a prefix", () => {
    const a = getSegmentFileName("x".repeat(240) + "-a", 0);
    const b = getSegmentFileName("x".repeat(240) + "-b", 0);
    expect(a).not.toBe(b);
  });
});

describe("findDownloadSegments", () => {
  test("follows the chain of contiguous segments", async () => {
    const dir = new FakeDirectory();
    dir.put(getSegmentFileName("f", 3), "def");
    dir.put(getSegmentFileName("f", 6), "gh");

    const segments = await findDownloadSegments(dir.asHandle(), "f", 3);

    expect(segments).toEqual([
      { name: ".f.sda-part-3", startOffset: 3, size: 3 },
      { name: ".f.sda-part-6", startOffset: 6, size: 2 },
    ]);
    expect(getSegmentsByteLength(segments)).toBe(5);
  });

  test("stops at an empty (never closed) segment", async () => {
    const dir = new FakeDirectory();
    dir.put(getSegmentFileName("f", 0), "abc");
    dir.put(getSegmentFileName("f", 3), "");
    dir.put(getSegmentFileName("f", 6), "orphan");

    const segments = await findDownloadSegments(dir.asHandle(), "f", 0);

    expect(segments.map((s) => s.startOffset)).toEqual([0]);
  });

  test("returns no segments when none exist", async () => {
    const dir = new FakeDirectory();
    expect(await findDownloadSegments(dir.asHandle(), "f", 10)).toEqual([]);
  });
});

describe("appendDownloadSegments", () => {
  test("appends segments to a non-empty base file", async () => {
    const dir = new FakeDirectory();
    const base = dir.put("f", "abc");
    dir.put(getSegmentFileName("f", 3), "def");
    dir.put(getSegmentFileName("f", 6), "gh");
    const segments = await findDownloadSegments(dir.asHandle(), "f", 3);

    await appendDownloadSegments(
      createFileHandle(base),
      dir.asHandle(),
      3,
      segments,
    );

    expect(dir.text("f")).toBe("abcdefgh");
    expect(base.createWritableCalls).toEqual([{ keepExistingData: true }]);
  });

  test("builds the file from segments when the base is empty", async () => {
    const dir = new FakeDirectory();
    const base = dir.put("f", "");
    dir.put(getSegmentFileName("f", 0), "abc");
    const segments = await findDownloadSegments(dir.asHandle(), "f", 0);

    await appendDownloadSegments(
      createFileHandle(base),
      dir.asHandle(),
      0,
      segments,
    );

    expect(dir.text("f")).toBe("abc");
    expect(base.createWritableCalls).toEqual([{ keepExistingData: false }]);
  });

  test("leaves the base untouched if a segment is missing", async () => {
    const dir = new FakeDirectory();
    const base = dir.put("f", "abc");
    dir.put(getSegmentFileName("f", 3), "def");
    const segments = await findDownloadSegments(dir.asHandle(), "f", 3);
    await removeDownloadSegments(dir.asHandle(), segments);

    await expect(
      appendDownloadSegments(
        createFileHandle(base),
        dir.asHandle(),
        3,
        segments,
      ),
    ).rejects.toThrow();
    expect(dir.text("f")).toBe("abc");
  });
});

describe("removeDownloadSegments", () => {
  test("removes segments and ignores ones already gone", async () => {
    const dir = new FakeDirectory();
    dir.put(getSegmentFileName("f", 0), "abc");
    const segments = [
      ...(await findDownloadSegments(dir.asHandle(), "f", 0)),
      { name: ".f.sda-part-3", startOffset: 3, size: 1 },
    ];

    await removeDownloadSegments(dir.asHandle(), segments);

    expect(dir.files.size).toBe(0);
  });
});

describe("removeAllDownloadSegments", () => {
  test("removes every segment of the file, chained or not, and nothing else", async () => {
    const dir = new FakeDirectory();
    dir.put("f", "abc");
    dir.put("other", "x");
    dir.put(getSegmentFileName("f", 3), "def");
    dir.put(getSegmentFileName("f", 999), "stale");
    dir.put(getSegmentFileName("f2", 0), "keep");
    dir.put(".f.sda-part-notanumber", "keep");

    await removeAllDownloadSegments(dir.asHandle(), "f");

    expect([...dir.files.keys()].sort()).toEqual(
      [".f.sda-part-notanumber", ".f2.sda-part-0", "f", "other"].sort(),
    );
  });
});
