import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import DatasetFiles from "./DatasetFiles";
import { type DatasetFile } from "../actions/datasets";

vi.mock("./DownloadOptionsMenu", () => ({
  DownloadOptionsMenu: () => null,
}));

function file(fileId: string, filePath: string): DatasetFile {
  return {
    fileId,
    filePath,
    size: 10,
    decryptedSize: 10,
    checksums: [],
    downloadUrl: "",
  };
}

describe("DatasetFiles path display", () => {
  it("shows the common prefix once and hides it in each row by default", () => {
    const html = renderToStaticMarkup(
      <DatasetFiles
        datasetId="ds"
        files={[
          file("f1", "proj/sub-2024/sample1.c4gh"),
          file("f2", "proj/sub-2024/sample2.c4gh"),
        ]}
      />,
    );

    expect(html).toContain("Show full paths");
    expect(html).toContain("Hide common path prefix");
    expect(html).toContain(
      'All paths start with <code class="file-path-prefix">proj/sub-2024/</code>',
    );
    expect(html).toContain(
      '<span class="visually-hidden">proj/sub-2024/</span>sample1.c4gh',
    );
    expect(html).toContain('id="dataset-files-table"');
    expect(html).toContain('aria-controls="dataset-files-table"');
  });

  it("omits the prefix controls when paths share no directory", () => {
    const html = renderToStaticMarkup(
      <DatasetFiles
        datasetId="ds"
        files={[file("f1", "a/x.c4gh"), file("f2", "b/y.c4gh")]}
      />,
    );

    expect(html).toContain("Show full paths");
    expect(html).not.toContain("Hide common path prefix");
    expect(html).not.toContain("All paths start with");
    expect(html).not.toContain("visually-hidden");
  });
});
