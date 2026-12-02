"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  createColumnPreferencesStore,
  mergeColumnWidths,
  parseColumnPreferences,
  toggleHiddenColumn,
} from "../lib/columnPreferences";

const store = createColumnPreferencesStore();

function subscribe(listener: () => void) {
  const unsubscribe = store.subscribe(listener);
  // Pick up changes made in other tabs of the same browser.
  const onStorage = (event: StorageEvent) => store.invalidate(event.key);
  window.addEventListener("storage", onStorage);
  return () => {
    unsubscribe();
    window.removeEventListener("storage", onStorage);
  };
}

/**
 * Hidden columns and column widths for a table, persisted per browser under
 * `storageKey`. The server render (and the first client render) uses the
 * defaults, so the stored choice is applied right after hydration.
 */
export function useColumnPreferences(
  storageKey: string,
  columns: readonly string[],
) {
  const raw = useSyncExternalStore(
    subscribe,
    () => store.read(storageKey),
    () => null,
  );
  const columnsKey = columns.join("\u0000");
  const preferences = useMemo(
    () => parseColumnPreferences(raw, columnsKey.split("\u0000")),
    [raw, columnsKey],
  );

  const toggleColumn = useCallback(
    (column: string) =>
      store.write(
        storageKey,
        toggleHiddenColumn(preferences, column, columnsKey.split("\u0000")),
      ),
    [storageKey, preferences, columnsKey],
  );

  const setColumnWidths = useCallback(
    (widths: Record<string, number | undefined>) =>
      store.write(storageKey, mergeColumnWidths(preferences, widths)),
    [storageKey, preferences],
  );

  const resetColumns = useCallback(
    () => store.write(storageKey, null),
    [storageKey],
  );

  return { preferences, toggleColumn, setColumnWidths, resetColumns };
}
