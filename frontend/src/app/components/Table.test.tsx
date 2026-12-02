import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Table, fixedTableWidth } from "./Table";

const rows = [
  { fileId: "f1", filePath: "a/b.c4gh", size: 1 },
  { fileId: "f2", filePath: "a/c.c4gh", size: 2 },
];

describe("Table", () => {
  it("renders all columns without resize handles by default", () => {
    const html = renderToStaticMarkup(<Table data={rows} />);

    expect(html).toContain("FILEID");
    expect(html).toContain("FILEPATH");
    expect(html).not.toContain("<colgroup");
    expect(html).not.toContain('role="separator"');
    expect(html).not.toContain("table-resizable");
  });

  it("leaves hidden columns out of the header and body", () => {
    const html = renderToStaticMarkup(
      <Table
        data={rows}
        headers={{ fileId: "File ID", filePath: "Path", size: "Size" }}
        hiddenColumns={["fileId"]}
      />,
    );

    expect(html).not.toContain("File ID");
    expect(html).not.toContain("f1");
    expect(html).toContain("Path");
    expect(html).toContain("a/b.c4gh");
  });

  it("adds a keyboard-focusable resize handle per visible column when resizable", () => {
    const html = renderToStaticMarkup(
      <Table
        data={rows}
        columns={["fileId", "filePath", "size"]}
        headers={{ fileId: "File ID", filePath: "Path", size: " " }}
        columnLabels={{ size: "Size" }}
        hiddenColumns={["fileId"]}
        onToggleRow={vi.fn()}
        onColumnWidthsChange={vi.fn()}
      />,
    );

    expect(html).toContain("table-resizable");
    expect(html).not.toContain("table-layout-fixed");
    expect(html.match(/role="separator"/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Resize Path column"');
    expect(html).toContain('aria-label="Resize Size column"');
    expect(html).not.toContain("Resize File ID column");
    expect(html).toContain('tabindex="0"');
    // select column + 2 visible data columns
    expect(html.match(/<col[ />]/g)).toHaveLength(3);
  });

  it("switches to a fixed layout once a visible column has a stored width", () => {
    const html = renderToStaticMarkup(
      <Table
        data={rows}
        columnWidths={{ filePath: 400 }}
        onColumnWidthsChange={vi.fn()}
      />,
    );

    expect(html).toContain("table-layout-fixed");
    expect(html).toContain('aria-valuenow="400"');
  });

  it("ignores stored widths of hidden columns for the layout mode", () => {
    const html = renderToStaticMarkup(
      <Table
        data={rows}
        hiddenColumns={["filePath"]}
        columnWidths={{ filePath: 400 }}
        onColumnWidthsChange={vi.fn()}
      />,
    );

    expect(html).not.toContain("table-layout-fixed");
  });
});

describe("fixedTableWidth", () => {
  const columns = ["fileId", "filePath", "size"] as const;

  it("sums the visible column widths plus the extra width", () => {
    expect(
      fixedTableWidth(columns, { fileId: 100, filePath: 300, size: 80 }, 72),
    ).toBe(552);
  });

  it("uses the default width for columns without a stored width", () => {
    expect(fixedTableWidth(columns, { filePath: 300 })).toBe(300 + 160 * 2);
  });

  it("shrinks when a column is made narrower", () => {
    const wide = fixedTableWidth(columns, { fileId: 100, filePath: 400 });
    const narrow = fixedTableWidth(columns, { fileId: 100, filePath: 150 });
    expect(wide - narrow).toBe(250);
  });
});
