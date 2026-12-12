import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DataSummaryBody } from "@/lib/services/types";

/**
 * The data screen hosts the manual transaction builder (`manual-transaction`):
 * the pipeline panel it links to is on the same page, and the builder ships in
 * the page's markup. It has no policy editor and no web-side transaction record.
 */

vi.mock("@/lib/services", () => ({
  getDataSummary: vi.fn(),
  listPolicies: vi.fn(),
  getSimoptHealth: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

// The reset button reads the router; the page's markup is what this case checks.
vi.mock("next/navigation", () => ({
  useRouter: vi.fn(() => ({ refresh: vi.fn(), push: vi.fn() })),
}));

import { getDataSummary, getSimoptHealth, listPolicies } from "@/lib/services";
import DataPage from "@/app/data/page";

const SUMMARY: DataSummaryBody = {
  dataset: null,
  labels: null,
  stories: [],
  policy: null,
  transactions: {
    count: 30_010,
    amountCents: 464_058_200,
    firstAt: "2025-01-01T00:00:00.000Z",
    lastAt: "2025-11-30T23:56:00.000Z",
    stories: 10,
  },
  featureRows: 30_010,
  ingest: {
    lastProcessedEventAt: "2026-01-01T00:00:00.000Z",
    processedEventCount: 30_010,
    lastEventId: "evt_1",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  ledger: {
    status: "up",
    transactions: 30_010,
    employees: 107,
    merchants: 207,
    departments: 8,
    totalAmountCents: 464_058_200,
    lastTransactionAt: "2025-11-30T23:56:00.000Z",
    seed: 1_337,
    featureVersion: "features-v1",
    fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
    rowCount: 30_010,
    seededAt: "2026-01-01T00:00:00.000Z",
  },
  lag: 0,
};

describe("data screen manual transaction builder", () => {
  it("renders the builder next to the pipeline it links to", async () => {
    vi.mocked(getDataSummary).mockResolvedValue(SUMMARY);
    vi.mocked(listPolicies).mockResolvedValue([]);
    vi.mocked(getSimoptHealth).mockRejectedValue(new Error("simopt is unreachable"));

    const html = renderToStaticMarkup(await DataPage());

    expect(html).toContain("The sandbox dataset");
    expect(html).toContain('id="pipeline"');
    expect(html).toContain("Send one real transaction");
    expect(html).toContain("POST /ledger/transactions");
    expect(html).toContain("Manual transaction");
    // No policy decision is computed or shown by the builder.
    expect(html).not.toContain("Hypothetical result");
  });
});
