"use client";

type ColumnOption = {
  key: string;
  label: string;
};

type ColumnVisibilityMenuProps = {
  columns: readonly ColumnOption[];
  hiddenColumns: readonly string[];
  onToggleColumn: (key: string) => void;
  onReset: () => void;
  canReset: boolean;
};

/**
 * Bootstrap dropdown with one checkbox per column. The menu stays open while
 * toggling (`data-bs-auto-close="outside"`) and the last visible column
 * cannot be unchecked.
 */
export default function ColumnVisibilityMenu({
  columns,
  hiddenColumns,
  onToggleColumn,
  onReset,
  canReset,
}: ColumnVisibilityMenuProps) {
  const visibleCount = columns.filter(
    (column) => !hiddenColumns.includes(column.key),
  ).length;

  return (
    <div className="dropdown">
      <button
        className="btn btn-outline-primary dropdown-toggle"
        type="button"
        data-bs-toggle="dropdown"
        data-bs-auto-close="outside"
        aria-expanded="false"
      >
        <i className="bi bi-layout-three-columns me-2" aria-hidden="true"></i>
        Columns
        {hiddenColumns.length > 0 && (
          <span className="visually-hidden">
            {` (${hiddenColumns.length} hidden)`}
          </span>
        )}
      </button>
      <div className="dropdown-menu column-visibility-menu p-2">
        <fieldset>
          <legend className="fs-6 fw-semibold px-2 mb-1">Show columns</legend>
          {columns.map((column) => {
            const isVisible = !hiddenColumns.includes(column.key);
            const id = `column-visibility-${column.key}`;
            return (
              <div className="form-check py-1 ms-2" key={column.key}>
                <input
                  id={id}
                  type="checkbox"
                  className="form-check-input"
                  checked={isVisible}
                  disabled={isVisible && visibleCount <= 1}
                  onChange={() => onToggleColumn(column.key)}
                  autoComplete="off"
                />
                <label className="form-check-label" htmlFor={id}>
                  {column.label}
                </label>
              </div>
            );
          })}
        </fieldset>
        <hr className="dropdown-divider" />
        <button
          type="button"
          className="dropdown-item rounded"
          onClick={onReset}
          disabled={!canReset}
        >
          Reset columns
        </button>
        <p className="small text-body-secondary px-2 mb-0 mt-1">
          Drag a column edge, or focus it and use the arrow keys, to resize.
        </p>
      </div>
    </div>
  );
}
