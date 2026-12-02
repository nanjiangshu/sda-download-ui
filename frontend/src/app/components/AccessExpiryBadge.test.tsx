import { describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import AccessExpiryBadge from "./AccessExpiryBadge";
import DatasetCard from "./DatasetCard";
import DatasetsList from "./DatasetsList";
import { formatDatasetDate } from "../lib/datasetFormat";
import type { DatasetMetadata } from "../actions/datasets";

vi.mock("next/navigation", () => ({
  usePathname: () => "/datasets",
}));

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-12-02T12:00:00Z");

const baseDataset: DatasetMetadata = {
  datasetId: "ds-1",
  date: "2026-01-15T10:00:00Z",
  files: 3,
  size: 1024,
};

describe("AccessExpiryBadge", () => {
  test.each([
    { offsetDays: 90, status: "active", text: "Access expires" },
    { offsetDays: 5, status: "soon", text: "Access expires soon:" },
    { offsetDays: -1, status: "expired", text: "Access expired" },
  ])("renders the $status state", ({ offsetDays, status, text }) => {
    const expiresAt = new Date(now + offsetDays * DAY).toISOString();

    const html = renderToStaticMarkup(
      <AccessExpiryBadge expiresAt={expiresAt} now={now} />,
    );

    expect(html).toContain(`data-access-expiry="${status}"`);
    expect(html).toContain(text);
    // Same formatter as the "Created" date, so the two stay consistent.
    expect(html).toContain(formatDatasetDate(expiresAt));
  });
});

describe("DatasetCard access expiry", () => {
  test("shows nothing when the backend sends no expiry", () => {
    const html = renderToStaticMarkup(
      <DatasetCard dataset={baseDataset} now={now} />,
    );

    expect(html).not.toContain("data-access-expiry");
    expect(html).not.toContain("Access expire");
  });

  test("shows the badge when an expiry is present", () => {
    const html = renderToStaticMarkup(
      <DatasetCard
        dataset={{
          ...baseDataset,
          accessExpiresAt: new Date(now + 3 * DAY).toISOString(),
        }}
        now={now}
      />,
    );

    expect(html).toContain('data-access-expiry="soon"');
  });
});

describe("DatasetsList access expiry", () => {
  test("renders unchanged cards when no dataset has an expiry", () => {
    const html = renderToStaticMarkup(
      <DatasetsList
        datasets={[baseDataset, { ...baseDataset, datasetId: "ds-2" }]}
      />,
    );

    expect(html).toContain("ds-2");
    expect(html).not.toContain("data-access-expiry");
  });

  test("omits the Access expires column when no dataset has an expiry", () => {
    const html = renderToStaticMarkup(
      <DatasetsList datasets={[baseDataset]} defaultViewMode="table" />,
    );

    expect(html).toContain("Dataset size");
    expect(html).not.toContain("Access expires");
  });

  test("adds the Access expires column when any dataset has an expiry", () => {
    const html = renderToStaticMarkup(
      <DatasetsList
        datasets={[
          baseDataset,
          {
            ...baseDataset,
            datasetId: "ds-2",
            accessExpiresAt: "2099-01-31T00:00:00Z",
          },
        ]}
        defaultViewMode="table"
      />,
    );

    expect(html).toContain("<th>Access expires</th>");
    expect(html).toContain('data-access-expiry="active"');
    // Rows without an expiry get a placeholder rather than a shifted cell.
    expect(html).toContain("<td>-</td>");
  });
});
