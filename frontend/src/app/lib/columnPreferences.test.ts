import { describe, it, expect, vi } from "vitest";
import {
  EMPTY_COLUMN_PREFERENCES,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  clampColumnWidth,
  createColumnPreferencesStore,
  mergeColumnWidths,
  parseColumnPreferences,
  serializeColumnPreferences,
  toggleHiddenColumn,
} from "./columnPreferences";

const COLUMNS = ["fileId", "filePath", "checksums"] as const;

function fakeStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => void data.set(key, value)),
    removeItem: vi.fn((key: string) => void data.delete(key)),
  };
}

describe("clampColumnWidth", () => {
  it("rounds and clamps to the allowed range", () => {
    expect(clampColumnWidth(10)).toBe(MIN_COLUMN_WIDTH);
    expect(clampColumnWidth(1e9)).toBe(MAX_COLUMN_WIDTH);
    expect(clampColumnWidth(123.6)).toBe(124);
  });
});

describe("parseColumnPreferences", () => {
  it("returns empty preferences for missing or malformed input", () => {
    expect(parseColumnPreferences(null, COLUMNS)).toEqual(
      EMPTY_COLUMN_PREFERENCES,
    );
    expect(parseColumnPreferences("{not json", COLUMNS)).toEqual(
      EMPTY_COLUMN_PREFERENCES,
    );
    expect(parseColumnPreferences("42", COLUMNS)).toEqual(
      EMPTY_COLUMN_PREFERENCES,
    );
    expect(parseColumnPreferences("null", COLUMNS)).toEqual(
      EMPTY_COLUMN_PREFERENCES,
    );
  });

  it("drops unknown columns, duplicates and invalid widths", () => {
    const raw = JSON.stringify({
      hidden: ["fileId", "fileId", "bogus", 3],
      widths: { filePath: 420, checksums: "wide", bogus: 100, fileId: 5 },
    });
    expect(parseColumnPreferences(raw, COLUMNS)).toEqual({
      hidden: ["fileId"],
      widths: { filePath: 420, fileId: MIN_COLUMN_WIDTH },
    });
  });

  it("never hides every column", () => {
    const raw = JSON.stringify({ hidden: [...COLUMNS] });
    expect(parseColumnPreferences(raw, COLUMNS).hidden).toEqual([]);
  });

  it("round-trips serialized preferences", () => {
    const prefs = { hidden: ["checksums"], widths: { filePath: 300 } };
    expect(
      parseColumnPreferences(serializeColumnPreferences(prefs), COLUMNS),
    ).toEqual(prefs);
  });
});

describe("toggleHiddenColumn", () => {
  it("hides and shows a column", () => {
    const hidden = toggleHiddenColumn(
      EMPTY_COLUMN_PREFERENCES,
      "fileId",
      COLUMNS,
    );
    expect(hidden.hidden).toEqual(["fileId"]);
    expect(toggleHiddenColumn(hidden, "fileId", COLUMNS).hidden).toEqual([]);
  });

  it("refuses to hide the last visible column", () => {
    const prefs = { hidden: ["fileId", "filePath"], widths: {} };
    expect(toggleHiddenColumn(prefs, "checksums", COLUMNS)).toBe(prefs);
  });
});

describe("mergeColumnWidths", () => {
  it("merges and clamps widths, ignoring undefined values", () => {
    const prefs = { hidden: [], widths: { fileId: 100 } };
    expect(
      mergeColumnWidths(prefs, { filePath: 30, checksums: undefined }),
    ).toEqual({
      hidden: [],
      widths: { fileId: 100, filePath: MIN_COLUMN_WIDTH },
    });
  });
});

describe("createColumnPreferencesStore", () => {
  it("reads from and writes to storage and notifies subscribers", () => {
    const storage = fakeStorage();
    const store = createColumnPreferencesStore(() => storage);
    const listener = vi.fn();
    store.subscribe(listener);

    expect(store.read("k")).toBeNull();
    store.write("k", { hidden: ["fileId"], widths: {} });

    expect(storage.data.get("k")).toBe('{"hidden":["fileId"],"widths":{}}');
    expect(store.read("k")).toBe('{"hidden":["fileId"],"widths":{}}');
    expect(listener).toHaveBeenCalledOnce();

    store.write("k", null);
    expect(storage.removeItem).toHaveBeenCalledWith("k");
    expect(store.read("k")).toBeNull();
  });

  it("keeps working in memory when storage throws", () => {
    const store = createColumnPreferencesStore(() => ({
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    }));

    expect(store.read("k")).toBeNull();
    expect(() =>
      store.write("k", { hidden: ["filePath"], widths: {} }),
    ).not.toThrow();
    expect(store.read("k")).toBe('{"hidden":["filePath"],"widths":{}}');
  });

  it("works without any storage (server side)", () => {
    const store = createColumnPreferencesStore(() => null);
    store.write("k", { hidden: [], widths: { fileId: 80 } });
    expect(store.read("k")).toBe('{"hidden":[],"widths":{"fileId":80}}');
  });

  it("re-reads storage after invalidate", () => {
    const storage = fakeStorage();
    const store = createColumnPreferencesStore(() => storage);
    store.write("k", { hidden: [], widths: {} });
    storage.data.set("k", '{"hidden":["fileId"]}');
    expect(store.read("k")).toBe('{"hidden":[],"widths":{}}');
    store.invalidate("k");
    expect(store.read("k")).toBe('{"hidden":["fileId"]}');
  });
});
