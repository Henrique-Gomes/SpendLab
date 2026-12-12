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
import { FEATURE_VERSION } from "@spendlab/domain/features";
import { DEFAULT_LABEL_AS_OF } from "@spendlab/domain/labels";
import { createFakeClickHouse } from "../clickhouse/testing.js";
import {
  STORY_ROW_LIMIT,
  createClickHouseAnalyticsStatsStore,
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


/** One stored row, complete enough for the stats queries. */
function storedRow(
  transactionId: string,
  occurredAt: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    transaction_id: transactionId,
    feature_version: FEATURE_VERSION,
    occurred_at: occurredAt,
    amount_cents: 4_200,
    is_story: false,
    employee_name: "Avery Chen",
    merchant_name: "Northwind meals 001",
    merchant_category: "meals",
    risk_outcome: "unknown",
    risk_type: "none",
    outcome_source: "pending",
    label_matured_at: null,
    risk_score: null,
    ...overrides,
  };
}

const SETTINGS = {
  url: "http://127.0.0.1:8123",
  database: "spendlab",
  username: undefined,
  password: undefined,
};

describe("ClickHouse analytics stats (task 2.3)", () => {
  it("derives the totals, the dataset metadata, and the watermark from ClickHouse", async () => {
    const fake = createFakeClickHouse();
    await fake.executor.insert("spendlab.policy_feature_rows", [
      storedRow("txn_a", "2025-02-01 10:00:00.000", { amount_cents: 1_000 }),
      storedRow("txn_b", "2025-03-01 10:00:00.000", {
        amount_cents: 2_000,
        is_story: true,
        risk_outcome: "bad",
        risk_type: "velocity",
        outcome_source: "chargeback",
        label_matured_at: "2025-04-24 18:05:00.000",
        risk_score: 78,
      }),
    ]);
    await fake.executor.insert("spendlab.ingest_state", [
      {
        last_processed_event_at: "2025-01-15 12:00:00.000",
        processed_event_count: 2,
        last_event_id: "event-b",
        updated_at: "2026-01-02 03:04:05.000",
      },
    ]);

    const stats = createClickHouseAnalyticsStatsStore({
      settings: SETTINGS,
      executor: fake.executor,
    });

    const state = await stats.read();
    expect(state).toMatchObject({
      featureRows: 2,
      transactions: {
        count: 2,
        amountCents: 3_000,
        firstAt: "2025-02-01T10:00:00.000Z",
        lastAt: "2025-03-01T10:00:00.000Z",
        stories: 1,
      },
      ingest: {
        lastProcessedEventAt: "2025-01-15T12:00:00.000Z",
        processedEventCount: 2,
        lastEventId: "event-b",
        updatedAt: "2026-01-02T03:04:05.000Z",
      },
    });
    expect(state.dataset).toMatchObject({
      featureVersion: FEATURE_VERSION,
      rowCount: 2,
      lastTransactionAt: "2025-03-01T10:00:00.000Z",
      labelAsOf: DEFAULT_LABEL_AS_OF.toISOString(),
    });
    expect(state.dataset?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(stats.configured).toBe(true);
  });

  it("reports an empty store as a zero state with no dataset", async () => {
    const fake = createFakeClickHouse();
    const stats = createClickHouseAnalyticsStatsStore({
      settings: SETTINGS,
      executor: fake.executor,
    });

    await expect(stats.read()).resolves.toEqual({
      featureRows: 0,
      dataset: null,
      ingest: {
        lastProcessedEventAt: null,
        processedEventCount: 0,
        lastEventId: null,
        updatedAt: null,
      },
      transactions: { count: 0, amountCents: 0, firstAt: null, lastAt: null, stories: 0 },
    });
  });

  it("projects the label coverage and the newest story rows", async () => {
    const fake = createFakeClickHouse();
    const rows = [
      storedRow("txn_story_old", "2025-11-10 10:00:00.000", {
        is_story: true,
        risk_outcome: "clean",
        risk_type: "none",
        outcome_source: "assumed_clean",
        label_matured_at: "2026-02-08 10:00:00.000",
        risk_score: 10,
      }),
      storedRow("txn_story_new", "2025-11-20 10:00:00.000", {
        is_story: true,
        risk_outcome: "bad",
        risk_type: "velocity",
        outcome_source: "chargeback",
        label_matured_at: "2026-02-18 10:00:00.000",
        risk_score: 78,
      }),
      storedRow("txn_plain", "2025-11-15 10:00:00.000"),
    ];
    // One immature row (maturity after the label date) counts as unknown.
    for (let index = 0; index < 8; index += 1) {
      rows.push(storedRow(`txn_extra_${index}`, `2025-10-0${index + 1} 10:00:00.000`, {
        is_story: true,
        risk_outcome: "clean",
        outcome_source: "assumed_clean",
        label_matured_at: "2025-12-30 10:00:00.000",
      }));
    }
    await fake.executor.insert("spendlab.policy_feature_rows", rows);

    const stats = createClickHouseAnalyticsStatsStore({
      settings: SETTINGS,
      executor: fake.executor,
    });

    const extras = await stats.readExtras();
    expect(extras.labels).toMatchObject({
      labelAsOf: DEFAULT_LABEL_AS_OF.toISOString(),
    });
    // 9 matured + decided rows (bad/clean) of 11; txn_plain is undecided.
    expect(extras.labels?.labeledRows).toBe(10);

    // Newest occurrence first, capped at seven.
    expect(extras.stories).toHaveLength(STORY_ROW_LIMIT);
    expect(extras.stories[0]).toMatchObject({
      transactionId: "txn_story_new",
      riskOutcome: "bad",
      outcomeSource: "chargeback",
      riskScore: 78,
    });
    expect(extras.stories[1]).toMatchObject({ transactionId: "txn_story_old", riskOutcome: "clean" });
  });
});
