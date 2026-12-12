import { describe, expect, it } from "vitest";
import { sha256 } from "@spendlab/domain/hash";
import {
  DATASET_FEATURE_VERSION,
  DATASET_SEED,
  DEPARTMENTS,
  EXPECTED_AUDIT_FINDINGS,
  EXPECTED_BAD_LABELS,
  EXPECTED_BASE_TRANSACTIONS,
  EXPECTED_CATEGORIES,
  EXPECTED_CHARGEBACKS,
  EXPECTED_CLEAN_LABELS,
  EXPECTED_DEPARTMENTS,
  EXPECTED_EMPLOYEES,
  EXPECTED_MANAGER_OVERRIDES,
  EXPECTED_MERCHANTS,
  EXPECTED_OUTCOME_OBSERVATIONS,
  EXPECTED_STORY_TRANSACTIONS,
  EXPECTED_SUPPORT_TRANSACTIONS,
  EXPECTED_TOTAL_AMOUNT_CENTS,
  EXPECTED_TRANSACTIONS,
  REFERENCE_FINGERPRINT,
  datasetFingerprint,
  deriveDatasetLabels,
  generateDataset,
  labelDistribution,
  ledgerFingerprint,
  toIngestRequests,
  toSeedOutcomes,
  totalAmountCents,
} from "./dataset.js";
import { parseIngestRequest } from "../transactions/validate.js";

/** Generous budget: the suite builds the full 30,010-row reference dataset. */
const TIMEOUT_MS = 120_000;

const dataset = generateDataset();
const labels = deriveDatasetLabels(dataset.rows);

describe("deterministic seed dataset", () => {
  it(
    "reproduces the documented counts, master data, and total spend",
    () => {
      expect(dataset.seed).toBe(1337);
      expect(DATASET_SEED).toBe(1337);
      expect(dataset.featureVersion).toBe("features-v1");
      expect(DATASET_FEATURE_VERSION).toBe("features-v1");

      expect(dataset.transactions.length).toBe(EXPECTED_TRANSACTIONS);
      expect(dataset.rows.length).toBe(EXPECTED_TRANSACTIONS);
      expect(EXPECTED_TRANSACTIONS).toBe(30_010);

      const base = dataset.transactions.filter((tx) => /^txn_\d{6}$/.test(tx.id));
      const story = dataset.rows.filter((row) => row.isStory);
      const support = dataset.transactions.filter(
        (tx) => !tx.isStory && !/^txn_\d{6}$/.test(tx.id),
      );
      expect(base.length).toBe(EXPECTED_BASE_TRANSACTIONS);
      expect(story.length).toBe(EXPECTED_STORY_TRANSACTIONS);
      expect(support.length).toBe(EXPECTED_SUPPORT_TRANSACTIONS);

      expect(dataset.employees.length).toBe(EXPECTED_EMPLOYEES);
      expect(dataset.merchants.length).toBe(EXPECTED_MERCHANTS);
      expect(dataset.departments.length).toBe(EXPECTED_DEPARTMENTS);
      expect(DEPARTMENTS.length).toBe(EXPECTED_DEPARTMENTS);
      expect(new Set(dataset.merchants.map((merchant) => merchant.category)).size).toBe(
        EXPECTED_CATEGORIES,
      );

      expect(totalAmountCents(dataset.rows)).toBe(EXPECTED_TOTAL_AMOUNT_CENTS);
      expect(EXPECTED_TOTAL_AMOUNT_CENTS / 100).toBe(4_640_582);
    },
    TIMEOUT_MS,
  );

  it(
    "produces the documented ledger fingerprint over sorted transaction ids",
    () => {
      expect(datasetFingerprint(dataset.rows)).toBe(REFERENCE_FINGERPRINT);
      expect(REFERENCE_FINGERPRINT).toBe(
        "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
      );

      // The rows are sorted by occurredAt then id; first/last are the window edges.
      const first = dataset.rows[0];
      const last = dataset.rows[dataset.rows.length - 1];
      expect(first?.occurredAt.toISOString()).toBe("2025-01-01T00:27:00.000Z");
      expect(first?.transactionId).toBe("txn_011923");
      expect(last?.occurredAt.toISOString()).toBe("2025-11-30T23:56:00.000Z");
      expect(last?.transactionId).toBe("txn_026200");
      expect(
        dataset.rows.every(
          (row, index) =>
            index === 0 ||
            (dataset.rows[index - 1].occurredAt.getTime() < row.occurredAt.getTime() ||
              (dataset.rows[index - 1].occurredAt.getTime() === row.occurredAt.getTime() &&
                dataset.rows[index - 1].transactionId < row.transactionId)),
        ),
      ).toBe(true);

      // 2025 window ending 2025-11-30, never later.
      expect(last?.occurredAt.getUTCFullYear()).toBe(2025);
      expect(last?.occurredAt.toISOString().slice(0, 10)).toBe("2025-11-30");
    },
    TIMEOUT_MS,
  );

  it("is the fingerprint of the documented JSON shape", () => {
    const rows = dataset.rows;
    expect(
      ledgerFingerprint({
        seed: DATASET_SEED,
        featureVersion: DATASET_FEATURE_VERSION,
        rows: rows.length,
        totalAmountCents: totalAmountCents(rows),
        first: rows[0]?.transactionId ?? null,
        last: rows[rows.length - 1]?.transactionId ?? null,
      }),
    ).toBe(REFERENCE_FINGERPRINT);

    // Any input change changes the fingerprint.
    expect(
      ledgerFingerprint({
        seed: DATASET_SEED,
        featureVersion: DATASET_FEATURE_VERSION,
        rows: rows.length - 1,
        totalAmountCents: totalAmountCents(rows),
        first: rows[0]?.transactionId ?? null,
        last: rows[rows.length - 1]?.transactionId ?? null,
      }),
    ).not.toBe(REFERENCE_FINGERPRINT);
  });

  it(
    "pins the computed feature columns to the documented digest",
    () => {
      const FIELDS = [
        "hourOfDay",
        "dayOfWeek",
        "isWeekend",
        "employeeDailySpendCents",
        "employeeMonthlySpendCents",
        "departmentMonthlySpendCents",
        "employeeCategoryMonthlySpendCents",
        "employeeTxnCount24h",
        "employeeTxnCount7d",
        "employeeMerchantTxnCount30d",
        "duplicateCount48h",
        "amountZscore",
        "isNewMerchant",
        "countryMismatch",
      ] as const;

      // The computed columns come from `@spendlab/domain/features`, the module
      // the simopt pipeline recomputes analytics rows with. Pinning them here
      // means a change to that shared algorithm cannot silently move the
      // reference dataset (and therefore the analytics parity target).
      const digest = sha256(
        JSON.stringify(dataset.rows.map((row) => FIELDS.map((field) => row[field]))),
      );
      expect(digest).toBe("6d20c287176885704b35865f27a47b1204e88e96f00f79533236319e2c3c2bda");
    },
    TIMEOUT_MS,
  );

  it(
    "regenerates identical rows on every run",
    () => {
      const second = generateDataset();
      expect(datasetFingerprint(second.rows)).toBe(REFERENCE_FINGERPRINT);
      expect(second.rows.length).toBe(dataset.rows.length);
      expect(totalAmountCents(second.rows)).toBe(totalAmountCents(dataset.rows));
      expect(second.rows).toEqual(dataset.rows);
      expect(second.transactions).toEqual(dataset.transactions);
      expect(second.employees).toEqual(dataset.employees);
      expect(second.merchants).toEqual(dataset.merchants);
    },
    TIMEOUT_MS,
  );

  it(
    "derives the deterministic outcome labels the seeded observations produce",
    () => {
      expect(labels.size).toBe(EXPECTED_TRANSACTIONS);

      const byOutcome: Record<string, number> = {};
      for (const row of dataset.rows) {
        const label = labels.get(row.transactionId);
        expect(label).toBeDefined();
        if (label === undefined) continue;

        byOutcome[label.riskOutcome] = (byOutcome[label.riskOutcome] ?? 0) + 1;

        // Matured at the documented window after the transaction, at the default label date.
        expect(label.labelMaturedAt.getTime()).toBe(row.occurredAt.getTime() + 90 * 86_400_000);
        expect(label.riskType.length).toBeGreaterThan(0);
        expect(label.riskType.length).toBeLessThanOrEqual(100);

        if (label.riskOutcome === "bad") {
          expect(["chargeback", "audit_finding"]).toContain(label.outcomeSource);
        } else if (label.riskOutcome === "clean") {
          expect(["manager_override", "assumed_clean"]).toContain(label.outcomeSource);
        } else {
          expect(label.outcomeSource).toBe("pending");
        }

        expect(Number.isInteger(row.riskScore)).toBe(true);
        expect(row.riskScore).toBeGreaterThanOrEqual(0);
        expect(row.riskScore).toBeLessThanOrEqual(100);
        expect(row.riskEngineVersion).toBe("risk-engine-sim@1");
        expect(row.riskScoreAsOf.getTime()).toBe(row.occurredAt.getTime());
      }

      // The default label date (2026-02-28) matures the whole 2025 window.
      expect(byOutcome.unknown ?? 0).toBe(0);
      expect(byOutcome.bad).toBe(EXPECTED_BAD_LABELS);
      expect(byOutcome.clean).toBe(EXPECTED_CLEAN_LABELS);
    },
    TIMEOUT_MS,
  );

  it(
    "generates the deterministic outcome observations the seed appends",
    () => {
      const outcomes = toSeedOutcomes(dataset);
      expect(outcomes).toHaveLength(EXPECTED_OUTCOME_OBSERVATIONS);

      const bySource: Record<string, number> = {};
      for (const outcome of outcomes) {
        bySource[outcome.source] = (bySource[outcome.source] ?? 0) + 1;
        // The id is the generator's, so a reseed writes the same source rows.
        expect(outcome.id).toBe(`oe_${outcome.transactionId}`);
        expect(outcome.amountCents).toBeGreaterThan(0);
        expect(outcome.riskType.length).toBeGreaterThan(0);
        expect(Number.isNaN(outcome.observedAt.getTime())).toBe(false);
      }
      expect(bySource).toEqual({
        chargeback: EXPECTED_CHARGEBACKS,
        audit_finding: EXPECTED_AUDIT_FINDINGS,
        manager_override: EXPECTED_MANAGER_OVERRIDES,
      });

      // Regeneration is identical: same rows, same order, same timestamps.
      expect(toSeedOutcomes(generateDataset())).toEqual(outcomes);

      // The observations reproduce the reference label distribution.
      expect(labelDistribution(deriveDatasetLabels(dataset.rows).values())).toEqual({
        bad: EXPECTED_BAD_LABELS,
        clean: EXPECTED_CLEAN_LABELS,
        unknown: 0,
      });
    },
    TIMEOUT_MS,
  );

  it(
    "builds ingest rows the ledger contract accepts, batch after batch",
    () => {
      const requests = toIngestRequests(dataset);
      expect(requests.length).toBe(EXPECTED_TRANSACTIONS);
      expect(requests[0]?.id).toBe(dataset.rows[0]?.transactionId);
      expect(requests.at(-1)?.id).toBe(dataset.rows.at(-1)?.transactionId);

      for (let index = 0; index < requests.length; index += 5_000) {
        const parsed = parseIngestRequest({ transactions: requests.slice(index, index + 5_000) });
        expect(parsed.ok).toBe(true);
      }

      const request = requests[0];
      expect(request?.riskEngineVersion).toBe("risk-engine-sim@1");
      expect(request?.riskScoreAsOf).toBe("2025-01-01T00:27:00.000Z");
      expect(request?.currency).toBe("USD");

      // Labels are observations now: the transaction event carries none of them,
      // and no analytics-only field leaks in here.
      for (const field of ["riskOutcome", "riskType", "outcomeSource", "labelMaturedAt"]) {
        expect(Object.keys(request ?? {})).not.toContain(field);
      }
      expect(Object.keys(request ?? {})).not.toContain("amountZscore");
      expect(Object.keys(request ?? {})).not.toContain("expectedAction");
      expect(Object.keys(request ?? {})).not.toContain("employeeTxnCount24h");
    },
    TIMEOUT_MS,
  );
});
