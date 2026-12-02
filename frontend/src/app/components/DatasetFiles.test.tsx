import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { DatasetFile } from "../actions/datasets";

vi.mock("../actions/datasets", () => ({}));
// The download menu needs the FSA batch download context; it is not under
// test here.
vi.mock("./DownloadOptionsMenu", () => ({
  DownloadOptionsMenu: () => null,
}));

import DatasetFiles from "./DatasetFiles";

const files: DatasetFile[] = [
  {
    fileId: "urn:file:1",
    filePath: "project/sample/reads_1.fastq.gz.c4gh",
    size: 2048,
    decryptedSize: 1024,
    checksums: [{ type: "sha256", checksum: "abc" }],
    downloadUrl: "",
  },
];

describe("DatasetFiles column controls", () => {
  it("renders the column menu with every column visible by default", () => {
    const html = renderToStaticMarkup(
      <DatasetFiles files={files} datasetId="ds1" />,
    );

    expect(html).toContain("Columns");
    expect(html).toContain("Show columns");
    for (const label of [
      "File ID",
      "Path",
      "Decrypted size",
      "Checksums",
      "Download",
    ]) {
      expect(html).toContain(`Resize ${label} column`);
    }
    // Nothing stored yet, so reset is disabled.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Reset columns/);
  });

  it("renders the table in automatic layout until a column is resized", () => {
    const html = renderToStaticMarkup(
      <DatasetFiles files={files} datasetId="ds1" />,
    );

    expect(html).toContain("table-resizable");
    expect(html).not.toContain("table-layout-fixed");
    expect(html).toContain("urn:file:1");
  });
});
