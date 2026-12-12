import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PipelinePanel } from "@/components/pipeline-panel";
import { pipelinePanel } from "@/lib/pipeline";
import type { DataSummaryBody, SimoptHealthBody } from "@/lib/services/types";

/**
 * The data screen's pipeline panel (`transaction-outcomes` phase 3B).
 *
 * The panel is the render half of `@/lib/pipeline`: these checks pin that both
 * event streams reach the markup — each with its own status, source/analytics
 * counts, processed counter, watermark, and lag — and that a lagging outcome
 * replica is visible next to a caught-up transaction stream rather than hidden
 * behind one combined number.
 */

function summary(overrides: Partial<DataSummaryBody> = {}): DataSummaryBody {
  return {
    dataset: null,
    labels: null,
    stories: [],
    policy: null,
    transactions: { count: 30_010, amountCents: 464_058_200, firstAt: null, lastAt: null, stories: 10 },
    featureRows: 30_010,
    outcomeRows: 20_472,
    ingest: {
      lastProcessedEventAt: "2026-01-01T00:00:00.000Z",
      processedEventCount: 30_010,
      lastEventId: "evt_last",
      updatedAt: "2026-01-01T00:00:01.000Z",
    },
    outcomeIngest: {
      lastProcessedEventAt: "2026-01-01T00:05:00.000Z",
      processedEventCount: 20_472,
      lastEventId: "oe_last",
      updatedAt: "2026-01-01T00:05:01.000Z",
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
      fingerprint: null,
      rowCount: 30_010,
      seededAt: "2026-01-01T00:00:00.000Z",
    },
    lag: 0,
    outcomeLag: 0,
    ...overrides,
  };
}

const HEALTH: SimoptHealthBody = {
  ok: true,
  service: "simopt",
  version: "0.1.0",
  control: "up",
  analytics: "up",
  queue: "up",
  stores: [],
};

describe("PipelinePanel", () => {
  it("renders both streams' counts, watermarks, and lags", () => {
    const html = renderToStaticMarkup(<PipelinePanel view={pipelinePanel(summary(), HEALTH)} />);

    expect(html).toContain("Transactions");
    expect(html).toContain("Outcomes");
    expect(html).toContain("Ledger transactions");
    expect(html).toContain("Source outcomes");
    expect(html).toContain("Feature rows");
    expect(html).toContain("Replica rows");
    expect(html).toContain("Transaction watermark");
    expect(html).toContain("Outcome watermark");
    expect(html).toContain("Transaction lag");
    expect(html).toContain("Outcome lag");
    expect(html).toContain("Processed outcomes");
    expect(html).toContain("30,010");
    expect(html).toContain("20,472");
    // Both lanes are caught up after a drain (status pill and banner headline).
    expect(html.match(/Caught up/g)?.length).toBeGreaterThanOrEqual(2);
    // The stores strip is present when health was read.
    expect(html).toContain("control up");
    expect(html).toContain("queue up");
  });

  it("shows a lagging outcome replica next to a caught-up transaction lane", () => {
    const html = renderToStaticMarkup(
      <PipelinePanel
        view={pipelinePanel(
          summary({
            outcomeRows: 20_462,
            outcomeLag: 10,
            outcomeIngest: { ...summary().outcomeIngest, processedEventCount: 20_462 },
          }),
          HEALTH,
        )}
      />,
    );

    expect(html).toContain("Outcome replica is behind");
    expect(html).toContain("10 source observations");
    expect(html).toContain("Behind");
    // The transaction lane is untouched by the outcome stream's lag.
    expect(html).toContain("Every committed transaction has a feature row");
    expect(html).toContain("Caught up");
  });

  it("says the store strip was not read when health failed", () => {
    const html = renderToStaticMarkup(<PipelinePanel view={pipelinePanel(summary(), null)} />);

    expect(html).toContain("simopt health unavailable");
    expect(html).not.toContain("control up");
  });
});
