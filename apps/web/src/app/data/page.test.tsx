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
  outcomeRows: 20_472,
  ingest: {
    lastProcessedEventAt: "2026-01-01T00:00:00.000Z",
    processedEventCount: 30_010,
    lastEventId: "evt_1",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  outcomeIngest: {
    lastProcessedEventAt: "2026-01-01T00:05:00.000Z",
    processedEventCount: 20_472,
    lastEventId: "oe_1",
    updatedAt: "2026-01-01T00:05:00.000Z",
  },
  ledger: {
    status: "up",
    transactions: 30_010,
    outcomes: 20_472,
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
  outcomeLag: 0,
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

  it("hosts the outcome-feedback panel with the source-accepted/replica split and the current replica state", async () => {
    vi.mocked(getDataSummary).mockResolvedValue({
      ...SUMMARY,
      labels: {
        labelAsOf: "2026-02-28T23:59:59.999Z",
        labeledRows: 30_010,
        unknownRows: 0,
        coverage: 1,
      },
    });
    vi.mocked(listPolicies).mockResolvedValue([]);
    vi.mocked(getSimoptHealth).mockRejectedValue(new Error("simopt is unreachable"));

    const html = renderToStaticMarkup(await DataPage());

    expect(html).toContain("Outcome feedback");
    expect(html).toContain("Record an observation for a transaction");
    expect(html).toContain("POST /ledger/transactions/:id/outcomes");
    expect(html).toContain("Source first · replica follows");
    expect(html).toContain("evaluates no policy");
    expect(html).toContain("does not fabricate a label");
    // The server-rendered replica view seeds the panel: source outcomes, replica
    // rows, the outcome lag, and the derived label coverage are already on screen.
    expect(html).toContain("Source outcomes");
    expect(html).toContain("Replica rows");
    expect(html).toContain("Label coverage");
    expect(html).toContain("20,472");
    expect(html).toContain("100.0%");
  });

  it("shows both event streams and the outcome replica behind the labels", async () => {
    vi.mocked(getDataSummary).mockResolvedValue(SUMMARY);
    vi.mocked(listPolicies).mockResolvedValue([]);
    vi.mocked(getSimoptHealth).mockResolvedValue({
      ok: true,
      service: "simopt",
      version: "0.1.0",
      control: "up",
      analytics: "up",
      queue: "up",
      stores: [],
    });

    const html = renderToStaticMarkup(await DataPage());

    // The pipeline panel's two lanes: transactions and outcomes, each with its
    // own status, counts, watermark, and lag.
    expect(html).toContain("Ledger transactions");
    expect(html).toContain("Feature rows");
    expect(html).toContain("Outcome replica");
    expect(html).toContain("Source outcomes");
    expect(html).toContain("Outcome replica caught up");
    expect(html).toContain("Caught up");
    expect(html).toContain("Transaction watermark");
    expect(html).toContain("Outcome watermark");
    expect(html).toContain("Transaction lag");
    // Outcome counts appear on the screen, not only inside the panel.
    expect(html).toContain("Outcome replica rows");
    expect(html).toContain("Outcome lag");
    // The label copy states the read-time derivation, not a stored row column.
    expect(html).toContain("Derived at read time, not a stored oracle");
    expect(html).toContain("transaction_outcomes");
    expect(html).toContain("assumed_clean");
    expect(html).not.toContain("carried on each live feature row");
  });

  it("warns that the label view is stale while the outcome replica is behind", async () => {
    vi.mocked(getDataSummary).mockResolvedValue({
      ...SUMMARY,
      outcomeRows: 20_462,
      outcomeLag: 10,
      outcomeIngest: { ...SUMMARY.outcomeIngest, processedEventCount: 20_462 },
    });
    vi.mocked(listPolicies).mockResolvedValue([]);
    vi.mocked(getSimoptHealth).mockRejectedValue(new Error("simopt is unreachable"));

    const html = renderToStaticMarkup(await DataPage());

    expect(html).toContain("Outcome replica is behind");
    expect(html).toContain("10 source observations");
    expect(html).toContain("can be stale until the outcome queue drains");
  });
});
