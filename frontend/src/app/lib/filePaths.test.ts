import { describe, it, expect } from "vitest";
import {
  commonDirectoryPrefix,
  splitPathForWrapping,
  stripPathPrefix,
} from "./filePaths";

describe("commonDirectoryPrefix", () => {
  it("returns the shared leading directory", () => {
    expect(
      commonDirectoryPrefix([
        "proj/sub-2024/sample1/reads.bam.c4gh",
        "proj/sub-2024/sample2/reads.bam.c4gh",
        "proj/sub-2024/README.md.c4gh",
      ]),
    ).toBe("proj/sub-2024/");
  });

  it("never cuts a directory or file name in half", () => {
    expect(
      commonDirectoryPrefix(["data/sample10.c4gh", "data/sample11.c4gh"]),
    ).toBe("data/");
    expect(commonDirectoryPrefix(["abc/x", "abd/y"])).toBe("");
  });

  it("keeps a leading slash for absolute paths", () => {
    expect(commonDirectoryPrefix(["/a/b/c", "/a/b/d"])).toBe("/a/b/");
    expect(commonDirectoryPrefix(["/a/x", "/b/y"])).toBe("/");
  });

  it("returns an empty string when nothing is shared", () => {
    expect(commonDirectoryPrefix(["a/x", "b/y"])).toBe("");
    expect(commonDirectoryPrefix(["x.c4gh", "y.c4gh"])).toBe("");
  });

  it("returns an empty string for fewer than two paths", () => {
    expect(commonDirectoryPrefix([])).toBe("");
    expect(commonDirectoryPrefix(["a/b/c"])).toBe("");
  });

  it("handles identical paths and paths that equal the prefix", () => {
    expect(commonDirectoryPrefix(["a/b", "a/b"])).toBe("a/");
    expect(commonDirectoryPrefix(["a/", "a/b"])).toBe("");
  });

  it("leaves a non-empty remainder for every path", () => {
    const paths = ["d/e/f/1", "d/e/f/2", "d/e/g"];
    const prefix = commonDirectoryPrefix(paths);
    expect(prefix).toBe("d/e/");
    for (const path of paths) {
      expect(path.startsWith(prefix)).toBe(true);
      expect(stripPathPrefix(path, prefix).length).toBeGreaterThan(0);
    }
  });
});

describe("stripPathPrefix", () => {
  it("removes a matching prefix", () => {
    expect(stripPathPrefix("a/b/c", "a/b/")).toBe("c");
  });

  it("leaves the path untouched when the prefix does not match or is empty", () => {
    expect(stripPathPrefix("a/b/c", "x/")).toBe("a/b/c");
    expect(stripPathPrefix("a/b/c", "")).toBe("a/b/c");
  });
});

describe("splitPathForWrapping", () => {
  it("splits after every separator and round-trips", () => {
    const path = "/proj/sub/file.c4gh";
    const parts = splitPathForWrapping(path);
    expect(parts).toEqual(["/", "proj/", "sub/", "file.c4gh"]);
    expect(parts.join("")).toBe(path);
  });

  it("handles paths without separators, trailing slashes and empty input", () => {
    expect(splitPathForWrapping("file")).toEqual(["file"]);
    expect(splitPathForWrapping("a/b/")).toEqual(["a/", "b/"]);
    expect(splitPathForWrapping("")).toEqual([]);
  });
});
