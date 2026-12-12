/**
 * Label coverage and the story sample (task 5.2a).
 *
 * `GET /api/data/summary` reports the pre-split `loadDatasetMetadata` numbers and
 * the dashboard's story rows, so the two pieces of arithmetic they depend on are
 * tested here directly: the 90-day maturity window and the label-view projection.
 * The SQL around them is covered by the route suite and the integration parity
 * test.
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_LABEL_AS_OF } from "@spendlab/domain/labels";
import {
  STORY_ROW_LIMIT,
  labelCoverage,
  labelCoverageWindow,
  storyRow,
  type StoryRowSource,
} from "./stats.js";

/** The seeded dataset's label date, as `FeatureMeta.labelAsOf` reports it. */
const SEED_LABEL_AS_OF = "2026-02-28T23:59:59.999Z";

/** The seeded dataset's newest occurrence; `occurredAt + 90 days` is a day earlier. */
const LAST_TRANSACTION_AT = "2025-11-30T23:56:00.000Z";

function story(overrides: Partial<StoryRowSource> = {}): StoryRowSource {
  return {
    transactionId: "txn_story_1",
    occurredAt: LAST_TRANSACTION_AT,
    employeeName: "Ada Lovelace",
    merchantName: "Northwind Software",
    merchantCategory: "software",
    amountCents: 48_000,
    riskOutcome: "bad",
    riskType: "near_cap",
    outcomeSource: "chargeback",
    labelMaturedAt: null,
    riskScore: 71,
    ...overrides,
  };
}

describe("labelCoverageWindow", () => {
  it("uses the dataset label date and a 90-day maturity cutoff", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);

    expect(window.labelAsOf.toISOString()).toBe(SEED_LABEL_AS_OF);
    // 2026-02-28 minus 90 days: the seeded window's last day.
    expect(window.cutoff.toISOString()).toBe("2025-11-30T23:59:59.999Z");
    expect(window.labelAsOf.getTime() - window.cutoff.getTime()).toBe(90 * 24 * 60 * 60 * 1000);
  });

  it("falls back to the default label date when the dataset carries none", () => {
    const window = labelCoverageWindow(null);

    expect(window.labelAsOf.toISOString()).toBe(DEFAULT_LABEL_AS_OF.toISOString());
    expect(window.cutoff.toISOString()).toBe("2025-11-30T23:59:59.999Z");
  });
});

describe("labelCoverage", () => {
  it("reports full coverage when every row is matured and labeled", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);

    expect(labelCoverage(window, 30_010, 30_010)).toEqual({
      labelAsOf: SEED_LABEL_AS_OF,
      labeledRows: 30_010,
      unknownRows: 0,
      coverage: 1,
    });
  });

  it("reports the rows still inside the maturity window as unknown", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);
    const coverage = labelCoverage(window, 30_010, 29_940);

    expect(coverage.labeledRows).toBe(29_940);
    expect(coverage.unknownRows).toBe(70);
    expect(coverage.coverage).toBeCloseTo(29_940 / 30_010, 10);
    expect(coverage.coverage).toBeLessThan(1);
  });

  it("never reports more labeled rows than the dataset holds", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);

    expect(labelCoverage(window, 10, 12)).toEqual({
      labelAsOf: SEED_LABEL_AS_OF,
      labeledRows: 10,
      unknownRows: 0,
      coverage: 1,
    });
    expect(labelCoverage(window, 10, -3).labeledRows).toBe(0);
    expect(labelCoverage(window, 0, 0)).toEqual({
      labelAsOf: SEED_LABEL_AS_OF,
      labeledRows: 0,
      unknownRows: 0,
      coverage: 0,
    });
  });
});

describe("storyRow", () => {
  it("reports the stored label of a matured story row", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);

    expect(storyRow(story(), window.labelAsOf)).toEqual({
      transactionId: "txn_story_1",
      occurredAt: LAST_TRANSACTION_AT,
      employeeName: "Ada Lovelace",
      merchantName: "Northwind Software",
      merchantCategory: "software",
      amountCents: 48_000,
      riskOutcome: "bad",
      riskType: "near_cap",
      outcomeSource: "chargeback",
      // No stored maturity: `occurredAt + 90 days`, the gate's own date.
      labelMaturedAt: "2026-02-28T23:56:00.000Z",
      riskScore: 71,
    });
  });

  it("reports a row still inside its window as unknown with its maturity date", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);
    const immature = story({
      occurredAt: "2025-12-15T09:00:00.000Z",
      riskOutcome: "clean",
      outcomeSource: "assumed_clean",
    });

    const row = storyRow(immature, window.labelAsOf);

    expect(row.riskOutcome).toBe("unknown");
    expect(row.riskType).toBe("none");
    expect(row.outcomeSource).toBe("pending");
    expect(row.labelMaturedAt).toBe("2026-03-15T09:00:00.000Z");
  });

  it("treats a maturity equal to the label date as matured and defaults a missing score", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);
    const boundary = story({
      labelMaturedAt: SEED_LABEL_AS_OF,
      riskScore: null,
    });

    const row = storyRow(boundary, window.labelAsOf);

    expect(row.riskOutcome).toBe("bad");
    expect(row.labelMaturedAt).toBe(SEED_LABEL_AS_OF);
    // Report-only and absent in the payload: `0`, never a fabricated score.
    expect(row.riskScore).toBe(0);
  });

  it("caps the story sample at seven rows", () => {
    expect(STORY_ROW_LIMIT).toBe(7);
  });
});
