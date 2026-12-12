/**
 * Event-to-feature-row mapping.
 *
 * Everything the payload decides must arrive unchanged; the simple time fields
 * must be derived from `occurredAt` in UTC; and the computed aggregate/velocity
 * features must start at the documented no-history values the feature pipeline
 * replaces inside the batch transaction.
 */

import { describe, expect, it } from "vitest";
import type { IngestedEvent } from "./event.js";
import { ANALYTICS_FEATURE_VERSION, buildFeatureRow, timeFeatures } from "./feature-row.js";

function event(overrides: Partial<IngestedEvent["transaction"]> = {}): IngestedEvent {
  return {
    eventId: "9f8b2c1e-6a4d-4f5c-9d3e-2b1a0c9d8e7f",
    publishedAt: new Date("2025-01-15T12:00:00.000Z"),
    transaction: {
      id: "txn_a",
      occurredAt: new Date("2025-01-14T10:32:00.000Z"),
      amountCents: 4_200,
      currency: "USD",
      description: "Team lunch",
      isStory: false,
      employee: {
        id: "emp_001",
        name: "Avery Chen",
        departmentId: "dep_eng",
        departmentName: "Engineering",
        seniority: "IC",
        country: "US",
      },
      merchant: {
        id: "mer_001",
        name: "Northwind meals 001",
        category: "meals",
        country: "US",
        approvedVendor: false,
      },
      riskOutcome: "unknown",
      riskType: "none",
      outcomeSource: "pending",
      labelMaturedAt: null,
      riskScore: null,
      riskEngineVersion: null,
      riskScoreAsOf: null,
      ...overrides,
    },
  };
}

describe("buildFeatureRow", () => {
  it("maps every field the payload decides", () => {
    const row = buildFeatureRow(
      event({
        occurredAt: new Date("2025-02-03T18:05:00.000Z"),
        amountCents: 18_500,
        currency: "EUR",
        description: "Client dinner",
        isStory: true,
        employee: {
          id: "emp_002",
          name: "Jordan Patel",
          departmentId: "dep_sales",
          departmentName: "Sales",
          seniority: "Senior",
          country: "GB",
        },
        merchant: {
          id: "mer_002",
          name: "Acme travel 002",
          category: "travel",
          country: "DE",
          approvedVendor: true,
        },
        riskOutcome: "bad",
        riskType: "velocity",
        outcomeSource: "chargeback",
        labelMaturedAt: new Date("2025-04-24T18:05:00.000Z"),
        riskScore: 78,
        riskEngineVersion: "risk-engine-sim@1",
        riskScoreAsOf: new Date("2025-02-03T18:05:00.000Z"),
      }),
    );

    expect(row).toMatchObject({
      transactionId: "txn_a",
      featureVersion: ANALYTICS_FEATURE_VERSION,
      occurredAt: new Date("2025-02-03T18:05:00.000Z"),
      amountCents: 18_500,
      currency: "EUR",
      employeeId: "emp_002",
      employeeName: "Jordan Patel",
      departmentId: "dep_sales",
      departmentName: "Sales",
      seniority: "Senior",
      employeeCountry: "GB",
      merchantId: "mer_002",
      merchantName: "Acme travel 002",
      merchantCategory: "travel",
      merchantCountry: "DE",
      approvedVendor: true,
      isStory: true,
      riskOutcome: "bad",
      riskType: "velocity",
      outcomeSource: "chargeback",
      labelMaturedAt: new Date("2025-04-24T18:05:00.000Z"),
      riskScore: 78,
      riskEngineVersion: "risk-engine-sim@1",
      riskScoreAsOf: new Date("2025-02-03T18:05:00.000Z"),
    });
    // The description is not a feature-row column: it stays in the event only.
    expect(row).not.toHaveProperty("description");
    expect(row).not.toHaveProperty("eventId");
    expect(row).not.toHaveProperty("publishedAt");
  });

  it("keeps absent label and risk fields null instead of inventing them", () => {
    const row = buildFeatureRow(event());

    expect(row.riskOutcome).toBe("unknown");
    expect(row.riskType).toBe("none");
    expect(row.outcomeSource).toBe("pending");
    expect(row.labelMaturedAt).toBeNull();
    expect(row.riskScore).toBeNull();
    expect(row.riskEngineVersion).toBeNull();
    expect(row.riskScoreAsOf).toBeNull();
  });

  it("derives the time features in UTC from occurredAt", () => {
    // 2025-01-14 is a Tuesday; 10:32 UTC.
    const row = buildFeatureRow(event());
    expect(row.hourOfDay).toBe(10);
    expect(row.dayOfWeek).toBe(2);
    expect(row.isWeekend).toBe(false);
  });

  it("marks Saturday and Sunday as weekend and Monday as a weekday", () => {
    const saturday = buildFeatureRow(
      event({ occurredAt: new Date("2025-01-18T23:59:00.000Z") }),
    );
    expect(saturday).toMatchObject({ hourOfDay: 23, dayOfWeek: 6, isWeekend: true });

    const sunday = buildFeatureRow(event({ occurredAt: new Date("2025-01-19T00:00:00.000Z") }));
    expect(sunday).toMatchObject({ hourOfDay: 0, dayOfWeek: 0, isWeekend: true });

    const monday = buildFeatureRow(event({ occurredAt: new Date("2025-01-20T00:00:00.000Z") }));
    expect(monday).toMatchObject({ hourOfDay: 0, dayOfWeek: 1, isWeekend: false });
  });

  it("uses UTC, not the host time zone, at a day boundary", () => {
    // 2025-01-14T23:30Z is Tuesday evening in UTC and already Wednesday in
    // UTC+1; the row must record Tuesday.
    expect(timeFeatures(new Date("2025-01-14T23:30:00.000Z"))).toEqual({
      hourOfDay: 23,
      dayOfWeek: 2,
      isWeekend: false,
    });
  });

  it("writes the no-history state for the computed features", () => {
    const row = buildFeatureRow(event({ amountCents: 7_500 }));

    // Spend aggregates start as the current transaction only.
    expect(row.employeeDailySpendCents).toBe(7_500);
    expect(row.employeeMonthlySpendCents).toBe(7_500);
    expect(row.departmentMonthlySpendCents).toBe(7_500);
    expect(row.employeeCategoryMonthlySpendCents).toBe(7_500);

    // The pipeline recomputes these from the persisted rows in the same
    // transaction, so the insert carries the honest "no prior rows" values.
    expect(row.employeeTxnCount24h).toBe(0);
    expect(row.employeeTxnCount7d).toBe(0);
    expect(row.employeeMerchantTxnCount30d).toBe(0);
    expect(row.duplicateCount48h).toBe(0);
    expect(row.amountZscore).toBe(0);
    expect(row.isNewMerchant).toBe(true);
  });

  it("derives countryMismatch from the payload rather than guessing", () => {
    expect(buildFeatureRow(event()).countryMismatch).toBe(false);

    const mismatch = buildFeatureRow(
      event({
        employee: {
          id: "emp_002",
          name: "Jordan Patel",
          departmentId: "dep_sales",
          departmentName: "Sales",
          seniority: "Senior",
          country: "GB",
        },
        merchant: {
          id: "mer_002",
          name: "Acme travel 002",
          category: "travel",
          country: "DE",
          approvedVendor: false,
        },
      }),
    );
    expect(mismatch.countryMismatch).toBe(true);
  });

  it("stamps the caller's feature version when one is given", () => {
    expect(buildFeatureRow(event(), { featureVersion: "features-v2" }).featureVersion).toBe(
      "features-v2",
    );
  });
});
