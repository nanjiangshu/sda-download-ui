import React, { ReactNode, useLayoutEffect, useRef, useState } from "react";
import {
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  clampColumnWidth,
} from "../lib/columnPreferences";

type CellValue = string | number | ReactNode;

type RowData = Record<string, CellValue>;

type ColumnWidths<T> = Partial<Record<keyof T, number>>;

type TableProps<T extends RowData> = {
  data: T[];
  columns?: (keyof T)[];
  headers?: Partial<Record<keyof T, string>>;
  getRowId?: (row: T) => string;
  selectedIds?: Set<string>;
  onToggleRow?: (id: string) => void;
  /** Columns to leave out of the rendered table. */
  hiddenColumns?: readonly (keyof T)[];
  /** Column widths in px. Once any visible column has a width the table
   *  switches to a fixed layout so the widths are respected. */
  columnWidths?: ColumnWidths<T>;
  /** Enables drag/keyboard resize handles. Called with the width of every
   *  visible column when a resize is committed. */
  onColumnWidthsChange?: (widths: ColumnWidths<T>) => void;
  /** Accessible column names, for columns whose header text is blank. */
  columnLabels?: Partial<Record<keyof T, string>>;
};

// Width given to a visible column that has no stored width while the table
// is in fixed layout (e.g. a column that was hidden and is shown again).
const DEFAULT_FIXED_COLUMN_WIDTH = 160;
const KEYBOARD_STEP = 10;
const KEYBOARD_LARGE_STEP = 50;

/** Width of the whole table in fixed layout: the sum of the visible column
 *  widths plus any extra (e.g. the selection column). Setting this on the
 *  table stops the browser from stretching the columns back out to 100% of
 *  the container, which would otherwise undo most of a resize that makes a
 *  column narrower. */
export function fixedTableWidth<K extends PropertyKey>(
  columns: readonly K[],
  widths: Partial<Record<NoInfer<K>, number>> | undefined,
  extra = 0,
): number {
  return columns.reduce(
    (total, column) => total + (widths?.[column] ?? DEFAULT_FIXED_COLUMN_WIDTH),
    extra,
  );
}

type DragState<T> = {
  column: keyof T;
  pointerId: number;
  startX: number;
  widths: ColumnWidths<T>;
};

export function Table<T extends RowData>({
  data,
  columns,
  headers,
  getRowId,
  selectedIds,
  onToggleRow,
  hiddenColumns,
  columnWidths,
  onColumnWidthsChange,
  columnLabels,
}: TableProps<T>) {
  const allColumns =
    columns ?? (data.length > 0 ? (Object.keys(data[0]) as (keyof T)[]) : []);
  const tableColumns = hiddenColumns?.length
    ? allColumns.filter((column) => !hiddenColumns.includes(column))
    : allColumns;

  const isSelectable = Boolean(onToggleRow);
  const isResizable = Boolean(onColumnWidthsChange);

  const tableRef = useRef<HTMLTableElement>(null);
  const headerCells = useRef(new Map<keyof T, HTMLTableCellElement>());
  const selectHeaderCell = useRef<HTMLTableCellElement>(null);
  const colElements = useRef(new Map<keyof T, HTMLTableColElement>());
  const dragState = useRef<DragState<T> | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const hasStoredWidths = tableColumns.some(
    (column) => columnWidths?.[column] !== undefined,
  );
  const isFixedLayout = isResizable && (hasStoredWidths || isDragging);

  // Widths are applied through the CSSOM rather than a `style` prop, in line
  // with the rest of the app avoiding inline style attributes (see the note
  // in globals.scss).
  const widthsKey = tableColumns
    .map((column) => `${String(column)}:${columnWidths?.[column] ?? ""}`)
    .join(",");
  useLayoutEffect(() => {
    if (!isResizable || dragState.current) return;
    for (const column of tableColumns) {
      const col = colElements.current.get(column);
      if (!col) continue;
      col.style.width = isFixedLayout
        ? `${columnWidths?.[column] ?? DEFAULT_FIXED_COLUMN_WIDTH}px`
        : "";
    }
    setTableWidth(isFixedLayout ? columnWidths : undefined);
    // widthsKey captures the relevant parts of tableColumns/columnWidths.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isResizable, isFixedLayout, widthsKey]);

  const formatHeader = (key: keyof T): string => {
    if (headers?.[key]) return headers[key]!;

    return String(key).toUpperCase();
  };

  const columnLabel = (key: keyof T): string =>
    columnLabels?.[key] ?? (formatHeader(key).trim() || String(key));

  const renderCell = (value: CellValue): ReactNode => {
    if (React.isValidElement(value)) {
      return value;
    }

    if (typeof value === "number") {
      return value.toString();
    }

    return value;
  };

  /** Current width of every visible column: stored value, else measured. */
  const measureWidths = (): ColumnWidths<T> => {
    const widths: ColumnWidths<T> = {};
    for (const column of tableColumns) {
      const stored = columnWidths?.[column];
      const measured = headerCells.current
        .get(column)
        ?.getBoundingClientRect().width;
      widths[column] = clampColumnWidth(
        stored ?? measured ?? DEFAULT_FIXED_COLUMN_WIDTH,
      );
    }
    return widths;
  };

  const selectColumnWidth = (): number =>
    selectHeaderCell.current?.getBoundingClientRect().width ?? 0;

  /** Sizes the table to its columns in fixed layout; clears it otherwise. */
  const setTableWidth = (widths: ColumnWidths<T> | undefined) => {
    const table = tableRef.current;
    if (!table) return;
    table.style.width = widths
      ? `${fixedTableWidth(tableColumns, widths, selectColumnWidth())}px`
      : "";
  };

  const applyWidths = (widths: ColumnWidths<T>) => {
    for (const column of tableColumns) {
      const col = colElements.current.get(column);
      if (col && widths[column] !== undefined) {
        col.style.width = `${widths[column]}px`;
      }
    }
    setTableWidth(widths);
  };

  const handlePointerDown = (
    event: React.PointerEvent<HTMLSpanElement>,
    column: keyof T,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const widths = measureWidths();
    dragState.current = {
      column,
      pointerId: event.pointerId,
      startX: event.clientX,
      widths,
    };
    // Freeze the current layout before switching to table-layout: fixed so
    // the other columns don't jump.
    applyWidths(widths);
    tableRef.current?.classList.add("table-layout-fixed");
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setIsDragging(true);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLSpanElement>) => {
    const drag = dragState.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const width = clampColumnWidth(
      (drag.widths[drag.column] ?? DEFAULT_FIXED_COLUMN_WIDTH) +
        event.clientX -
        drag.startX,
    );
    applyWidths({ ...drag.widths, [drag.column]: width });
  };

  const handlePointerEnd = (event: React.PointerEvent<HTMLSpanElement>) => {
    const drag = dragState.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragState.current = null;
    const width = clampColumnWidth(
      (drag.widths[drag.column] ?? DEFAULT_FIXED_COLUMN_WIDTH) +
        event.clientX -
        drag.startX,
    );
    setIsDragging(false);
    onColumnWidthsChange?.({ ...drag.widths, [drag.column]: width });
  };

  const handleKeyDown = (
    event: React.KeyboardEvent<HTMLSpanElement>,
    column: keyof T,
  ) => {
    const step = event.shiftKey ? KEYBOARD_LARGE_STEP : KEYBOARD_STEP;
    let delta: number;
    if (event.key === "ArrowLeft") delta = -step;
    else if (event.key === "ArrowRight") delta = step;
    else return;
    event.preventDefault();
    const widths = measureWidths();
    onColumnWidthsChange?.({
      ...widths,
      [column]: clampColumnWidth(
        (widths[column] ?? DEFAULT_FIXED_COLUMN_WIDTH) + delta,
      ),
    });
  };

  const tableClassName = [
    "table",
    isResizable && "table-resizable",
    isFixedLayout && "table-layout-fixed",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="table-responsive">
      <table className={tableClassName} ref={tableRef}>
        {isResizable && (
          <colgroup>
            {isSelectable && <col className="col-select" />}
            {tableColumns.map((column) => (
              <col
                key={String(column)}
                ref={(el) => {
                  if (el) colElements.current.set(column, el);
                  else colElements.current.delete(column);
                }}
              />
            ))}
          </colgroup>
        )}
        <thead>
          <tr>
            {isSelectable && (
              <th scope="col" ref={selectHeaderCell}>
                Select
              </th>
            )}
            {tableColumns.map((column) => (
              <th
                key={String(column)}
                ref={(el) => {
                  if (el) headerCells.current.set(column, el);
                  else headerCells.current.delete(column);
                }}
              >
                {formatHeader(column)}
                {isResizable && (
                  <span
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={`Resize ${columnLabel(column)} column`}
                    aria-valuemin={MIN_COLUMN_WIDTH}
                    aria-valuemax={MAX_COLUMN_WIDTH}
                    aria-valuenow={columnWidths?.[column]}
                    title="Drag or use the arrow keys to resize"
                    tabIndex={0}
                    className="column-resize-handle"
                    onPointerDown={(event) => handlePointerDown(event, column)}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerEnd}
                    onPointerCancel={handlePointerEnd}
                    onKeyDown={(event) => handleKeyDown(event, column)}
                  />
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.map((row, rowIndex) => {
            const rowId = getRowId?.(row);
            const isSelected = rowId ? selectedIds?.has(rowId) : false;
            return (
              <tr key={rowId ?? rowIndex}>
                {isSelectable && (
                  <td>
                    <input
                      type="checkbox"
                      className="form-check-input file-selection-checkbox"
                      checked={isSelected}
                      onChange={() => {
                        if (rowId) {
                          onToggleRow?.(rowId);
                        }
                      }}
                      aria-label="Select file"
                      autoComplete="off"
                    />
                  </td>
                )}
                {tableColumns.map((column) => (
                  <td key={String(column)}>{renderCell(row[column])}</td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
