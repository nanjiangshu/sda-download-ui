import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { FilePathCell } from "./FilePathCell";

const path = "proj/sub-2024/sample1/reads.bam.c4gh";

describe("FilePathCell", () => {
  it("truncates the full path by default", () => {
    const html = renderToStaticMarkup(<FilePathCell filePath={path} />);

    expect(html).toContain('class="clipboard-value-truncate"');
    expect(html).toContain(path);
    expect(html).not.toContain("visually-hidden");
    expect(html).toContain(`aria-label="Copy ${path} to clipboard"`);
  });

  it("hides the common prefix visually but keeps it for screen readers", () => {
    const html = renderToStaticMarkup(
      <FilePathCell filePath={path} hiddenPrefix="proj/sub-2024/" />,
    );

    expect(html).toContain(
      '<span class="visually-hidden">proj/sub-2024/</span>sample1/reads.bam.c4gh',
    );
    // Copying always uses the full path.
    expect(html).toContain(`aria-label="Copy ${path} to clipboard"`);
  });

  it("ignores a prefix that does not match the path", () => {
    const html = renderToStaticMarkup(
      <FilePathCell filePath={path} hiddenPrefix="other/" />,
    );

    expect(html).not.toContain("visually-hidden");
    expect(html).toContain(path);
  });

  it("shows the whole path with break opportunities after each / when expanded", () => {
    const html = renderToStaticMarkup(
      <FilePathCell filePath={path} hiddenPrefix="proj/" expanded />,
    );

    expect(html).toContain('class="file-path-wrap"');
    expect(html).not.toContain("clipboard-value-truncate");
    expect(html).toContain("sub-2024/<wbr/>sample1/<wbr/>reads.bam.c4gh<wbr/>");
  });
});
