/**
 * Analytics stats: totals, watermarks, outcome replica state, label coverage,
 * and the story sample.
 *
 * `transaction-outcomes` derives labels at read time, so the coverage block and
 * the story sample are the same `deriveLabels` view the metrics and the
 * optimizer use, computed from the replica and each row's occurrence time. The
 * outcome replica count and its independent watermark are part of the same read
 * model as the transaction watermark.
 */

import { describe, expect, it } from "vitest";
import { FEATURE_VERSION } from "@spendlab/domain/features";
import { DEFAULT_LABEL_AS_OF } from "@spendlab/domain/labels";
import { createFakeClickHouse } from "../clickhouse/testing.js";
import { EMPTY_WATERMARK } from "./dataset.js";
import {
  createClickHouseAnalyticsStatsStore,
  datasetLabels,
  labelCoverage,
  labelCoverageWindow,
  storyRow,
  type StoryRowSource,
} from "./stats.js";
import type { ReplicaOutcome } from "./outcomes.js";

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
  it("reports full coverage when every row is labeled", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);

    expect(labelCoverage(window, 30_010, 30_010)).toEqual({
      labelAsOf: SEED_LABEL_AS_OF,
      labeledRows: 30_010,
      unknownRows: 0,
      coverage: 1,
    });
  });

  it("reports the unlabeled rows as unknown", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);
    const coverage = labelCoverage(window, 30_010, 29_940);

    expect(coverage.labeledRows).toBe(29_940);
    expect(coverage.unknownRows).toBe(70);
    expect(coverage.coverage).toBeCloseTo(29_940 / 30_010, 10);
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
  const outcome = (overrides: Partial<ReplicaOutcome> = {}): ReplicaOutcome => ({
    outcomeId: "oe_txn_story_1",
    transactionId: "txn_story_1",
    source: "chargeback",
    outcome: "bad",
    riskType: "near_cap",
    observedAt: new Date("2026-02-28T23:56:00.000Z"),
    amountCents: 48_000,
    ...overrides,
  });

  it("reports the derived bad label of a matured story row", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);

    expect(storyRow(story(), window.labelAsOf, [outcome()])).toEqual({
      transactionId: "txn_story_1",
      occurredAt: LAST_TRANSACTION_AT,
      employeeName: "Ada Lovelace",
      merchantName: "Northwind Software",
      merchantCategory: "software",
      amountCents: 48_000,
      riskOutcome: "bad",
      riskType: "near_cap",
      outcomeSource: "chargeback",
      // `occurredAt + 90 days`, the maturity the label view reports.
      labelMaturedAt: "2026-02-28T23:56:00.000Z",
      riskScore: 71,
    });
  });

  it("reports a manager-override clean label", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);

    const row = storyRow(story(), window.labelAsOf, [
      outcome({
        source: "manager_override",
        outcome: "clean",
        riskType: "none",
        observedAt: new Date("2025-12-01T23:56:00.000Z"),
      }),
    ]);

    expect(row.riskOutcome).toBe("clean");
    expect(row.outcomeSource).toBe("manager_override");
  });

  it("reports assumed clean when the matured row has no observation", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);
    const row = storyRow(story(), window.labelAsOf, []);

    expect(row.riskOutcome).toBe("clean");
    expect(row.outcomeSource).toBe("assumed_clean");
  });

  it("reports a row still inside its window as unknown with its maturity date", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);
    const immature = story({ occurredAt: "2025-12-15T09:00:00.000Z" });

    const row = storyRow(immature, window.labelAsOf, []);

    expect(row.riskOutcome).toBe("unknown");
    expect(row.riskType).toBe("none");
    expect(row.outcomeSource).toBe("pending");
    expect(row.labelMaturedAt).toBe("2026-03-15T09:00:00.000Z");
  });

  it("reports an absent score as zero, never a fabricated one", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);

    expect(storyRow(story({ riskScore: null }), window.labelAsOf).riskScore).toBe(0);
  });
});

describe("datasetLabels", () => {
  it("decides every row of a matured dataset and counts the unknown ones", () => {
    const window = labelCoverageWindow(SEED_LABEL_AS_OF);
    const inputs = [
      { transactionId: "txn_a", occurredAt: new Date(LAST_TRANSACTION_AT) },
      { transactionId: "txn_b", occurredAt: new Date(LAST_TRANSACTION_AT) },
      { transactionId: "txn_immature", occurredAt: new Date("2025-12-15T09:00:00.000Z") },
    ];

    const labels = datasetLabels(inputs, [
      {
        outcomeId: "oe_txn_b",
        transactionId: "txn_b",
        source: "chargeback",
        outcome: "bad",
        riskType: "velocity",
        observedAt: new Date("2026-01-01T00:00:00.000Z"),
        amountCents: null,
      },
    ], window.labelAsOf);

    expect(labels.map((label) => [label.transactionId, label.riskOutcome])).toEqual([
      ["txn_a", "clean"],
      ["txn_b", "bad"],
      ["txn_immature", "unknown"],
    ]);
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

describe("ClickHouse analytics stats", () => {
  it("derives the totals, the dataset metadata, and both watermarks from ClickHouse", async () => {
    const fake = createFakeClickHouse();
    await fake.executor.insert("spendlab.policy_feature_rows", [
      storedRow("txn_a", "2025-02-01 10:00:00.000", { amount_cents: 1_000 }),
      storedRow("txn_b", "2025-03-01 10:00:00.000", {
        amount_cents: 2_000,
        is_story: true,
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
    await fake.executor.insert("spendlab.transaction_outcomes", [
      {
        outcome_id: "outcome_a",
        transaction_id: "txn_b",
        source: "chargeback",
        outcome: "bad",
        risk_type: "velocity",
        observed_at: "2025-04-24 18:05:00.000",
        amount_cents: 2_000,
      },
    ]);
    await fake.executor.insert("spendlab.outcome_ingest_state", [
      {
        last_processed_event_at: "2025-01-15 12:00:09.000",
        processed_event_count: 1,
        last_event_id: "event-outcome-a",
        updated_at: "2026-01-02 03:04:06.000",
      },
    ]);

    const stats = createClickHouseAnalyticsStatsStore({
      settings: SETTINGS,
      executor: fake.executor,
    });

    const state = await stats.read();
    expect(state).toMatchObject({
      featureRows: 2,
      outcomeRows: 1,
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
      outcomeIngest: {
        lastProcessedEventAt: "2025-01-15T12:00:09.000Z",
        processedEventCount: 1,
        lastEventId: "event-outcome-a",
        updatedAt: "2026-01-02T03:04:06.000Z",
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
      outcomeRows: 0,
      dataset: null,
      ingest: EMPTY_WATERMARK,
      outcomeIngest: EMPTY_WATERMARK,
      transactions: { count: 0, amountCents: 0, firstAt: null, lastAt: null, stories: 0 },
    });
  });

  it("derives the label coverage and the newest story rows from the replica", async () => {
    const fake = createFakeClickHouse();
    const rows = [
      storedRow("txn_story_old", "2025-11-10 10:00:00.000", {
        is_story: true,
        risk_score: 10,
      }),
      storedRow("txn_story_new", "2025-11-20 10:00:00.000", {
        is_story: true,
        risk_score: 78,
      }),
      storedRow("txn_plain", "2025-11-15 10:00:00.000"),
    ];
    for (let index = 0; index < 8; index += 1) {
      rows.push(
        storedRow(`txn_extra_${index}`, `2025-10-0${index + 1} 10:00:00.000`, {
          is_story: true,
        }),
      );
    }
    await fake.executor.insert("spendlab.policy_feature_rows", rows);
    await fake.executor.insert("spendlab.transaction_outcomes", [
      {
        outcome_id: "oe_txn_story_new",
        transaction_id: "txn_story_new",
        source: "chargeback",
        outcome: "bad",
        risk_type: "velocity",
        observed_at: "2026-02-18 10:00:00.000",
        amount_cents: 4_200,
      },
      {
        outcome_id: "oe_txn_story_old",
        transaction_id: "txn_story_old",
        source: "manager_override",
        outcome: "clean",
        risk_type: "none",
        observed_at: "2025-11-11 10:00:00.000",
        amount_cents: 4_200,
      },
    ]);

    const stats = createClickHouseAnalyticsStatsStore({
      settings: SETTINGS,
      executor: fake.executor,
    });

    const extras = await stats.readExtras();
    // Every row of the fixture is matured at the dataset label date, so the
    // derived view decides all of them: coverage is full.
    expect(extras.labels).toEqual({
      labelAsOf: DEFAULT_LABEL_AS_OF.toISOString(),
      labeledRows: rows.length,
      unknownRows: 0,
      coverage: 1,
    });

    // Newest occurrence first, capped at seven, each with its own derived label.
    expect(extras.stories).toHaveLength(7);
    expect(extras.stories[0]).toMatchObject({
      transactionId: "txn_story_new",
      riskOutcome: "bad",
      riskType: "velocity",
      outcomeSource: "chargeback",
      riskScore: 78,
    });
    expect(extras.stories[1]).toMatchObject({
      transactionId: "txn_story_old",
      riskOutcome: "clean",
      outcomeSource: "manager_override",
    });
  });

  it("reports no label coverage before the first batch", async () => {
    const fake = createFakeClickHouse();
    const stats = createClickHouseAnalyticsStatsStore({
      settings: SETTINGS,
      executor: fake.executor,
    });

    await expect(stats.readExtras()).resolves.toEqual({ labels: null, stories: [] });
  });
});
