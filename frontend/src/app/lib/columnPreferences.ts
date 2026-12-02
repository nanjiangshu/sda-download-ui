// Per-browser preferences for which table columns are hidden and how wide
// they are. Stored as JSON in localStorage. Everything read back from storage
// is treated as untrusted: unknown columns, bad widths and malformed JSON are
// dropped so that a stale or hand-edited entry can never break the table.

export type ColumnPreferences = {
  hidden: string[];
  widths: Record<string, number>;
};

export const MIN_COLUMN_WIDTH = 60;
export const MAX_COLUMN_WIDTH = 2000;

export const EMPTY_COLUMN_PREFERENCES: ColumnPreferences = {
  hidden: [],
  widths: {},
};

export function clampColumnWidth(width: number): number {
  return Math.min(
    MAX_COLUMN_WIDTH,
    Math.max(MIN_COLUMN_WIDTH, Math.round(width)),
  );
}

/**
 * Parse a stored preferences string. Unknown columns are ignored, widths are
 * clamped, and if every known column would be hidden the hidden list is
 * discarded so the table always shows at least one column.
 */
export function parseColumnPreferences(
  raw: string | null,
  knownColumns: readonly string[],
): ColumnPreferences {
  if (!raw) return EMPTY_COLUMN_PREFERENCES;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_COLUMN_PREFERENCES;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return EMPTY_COLUMN_PREFERENCES;
  }

  const known = new Set(knownColumns);
  const { hidden, widths } = parsed as Record<string, unknown>;

  const hiddenColumns = Array.isArray(hidden)
    ? [
        ...new Set(
          hidden.filter(
            (c): c is string => typeof c === "string" && known.has(c),
          ),
        ),
      ]
    : [];

  const columnWidths: Record<string, number> = {};
  if (typeof widths === "object" && widths !== null) {
    for (const [column, width] of Object.entries(widths)) {
      if (known.has(column) && typeof width === "number" && isFinite(width)) {
        columnWidths[column] = clampColumnWidth(width);
      }
    }
  }

  return {
    hidden: hiddenColumns.length >= known.size ? [] : hiddenColumns,
    widths: columnWidths,
  };
}

export function serializeColumnPreferences(prefs: ColumnPreferences): string {
  return JSON.stringify({ hidden: prefs.hidden, widths: prefs.widths });
}

/**
 * Toggle whether `column` is hidden. Hiding the last visible column is a
 * no-op so the user cannot end up with an empty table.
 */
export function toggleHiddenColumn(
  prefs: ColumnPreferences,
  column: string,
  knownColumns: readonly string[],
): ColumnPreferences {
  if (prefs.hidden.includes(column)) {
    return { ...prefs, hidden: prefs.hidden.filter((c) => c !== column) };
  }
  const visibleCount = knownColumns.filter(
    (c) => !prefs.hidden.includes(c),
  ).length;
  if (visibleCount <= 1) return prefs;
  return { ...prefs, hidden: [...prefs.hidden, column] };
}

export function mergeColumnWidths(
  prefs: ColumnPreferences,
  widths: Record<string, number | undefined>,
): ColumnPreferences {
  const next = { ...prefs.widths };
  for (const [column, width] of Object.entries(widths)) {
    if (typeof width === "number" && isFinite(width)) {
      next[column] = clampColumnWidth(width);
    }
  }
  return { ...prefs, widths: next };
}

// --- storage access -------------------------------------------------------

type KeyValueStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function getLocalStorage(): KeyValueStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    // Accessing localStorage throws in some privacy modes / sandboxed frames.
    return null;
  }
}

/**
 * A tiny external store for column preferences, suitable for
 * `useSyncExternalStore`. Values written in this session are kept in memory
 * as well, so toggling still works when localStorage is unavailable (the
 * choice is then simply not persisted).
 */
export function createColumnPreferencesStore(
  getStorage: () => KeyValueStorage | null = getLocalStorage,
) {
  const memory = new Map<string, string | null>();
  const listeners = new Set<() => void>();

  const notify = () => listeners.forEach((listener) => listener());

  return {
    read(key: string): string | null {
      if (memory.has(key)) return memory.get(key) ?? null;
      try {
        return getStorage()?.getItem(key) ?? null;
      } catch {
        return null;
      }
    },
    write(key: string, prefs: ColumnPreferences | null): void {
      const value = prefs ? serializeColumnPreferences(prefs) : null;
      memory.set(key, value);
      try {
        const storage = getStorage();
        if (value === null) storage?.removeItem(key);
        else storage?.setItem(key, value);
      } catch {
        // Quota exceeded or storage disabled: keep the in-memory value only.
      }
      notify();
    },
    /** Drop the in-memory copy, e.g. after another tab changed storage. */
    invalidate(key: string | null): void {
      if (key === null) memory.clear();
      else memory.delete(key);
      notify();
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
