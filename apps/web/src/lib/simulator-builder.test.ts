/**
 * Single-transaction builder logic (`simulate-single-transaction`).
 *
 * The builder must send a **complete** context, with hour/day/weekend derived from
 * the chosen timestamp in UTC (never the host time zone), and it must not send
 * anything when an input is invalid. The key list below is typed
 * `Record<keyof PolicyContext, true>`, so a field added to the evaluator's type
 * fails this suite's type-check instead of being silently omitted.
 */

import { describe, expect, it } from "vitest";
import type { PolicyContext } from "@spendlab/domain/evaluator";
import {
  DEFAULT_BUILDER_FORM,
  buildEvaluationRequest,
  deriveOccurrence,
  dollarsToCents,
  parseCount,
  parseOccurrence,
  parseZscore,
} from "./simulator-builder";

/** Every `PolicyContext` field the builder must send (compile-time complete). */
const CONTEXT_KEYS: Record<keyof PolicyContext, true> = {
  transactionId: true,
  occurredAt: true,
  employeeId: true,
  employeeName: true,
  departmentId: true,
  departmentName: true,
  seniority: true,
  employeeCountry: true,
  merchantId: true,
  merchantName: true,
  merchantCategory: true,
  merchantCountry: true,
  approvedVendor: true,
  amountCents: true,
  currency: true,
  hourOfDay: true,
  dayOfWeek: true,
  isWeekend: true,
  employeeDailySpendCents: true,
  employeeMonthlySpendCents: true,
  departmentMonthlySpendCents: true,
  employeeCategoryMonthlySpendCents: true,
  employeeTxnCount24h: true,
  employeeTxnCount7d: true,
  employeeMerchantTxnCount30d: true,
  duplicateCount48h: true,
  amountZscore: true,
  isNewMerchant: true,
  countryMismatch: true,
  isStory: true,
};

describe("occurrence time derivation", () => {
  it("reads a datetime-local value as UTC", () => {
    expect(parseOccurrence("2025-03-03T23:30")?.toISOString()).toBe("2025-03-03T23:30:00.000Z");
    expect(deriveOccurrence("2025-03-03T23:30")).toEqual({
      hourOfDay: 23,
      dayOfWeek: 1,
      isWeekend: false,
    });
  });

  it("derives hour, day of week, and weekend from the selected timestamp", () => {
    // Saturday 09:05 UTC.
    expect(deriveOccurrence("2025-03-01T09:05")).toEqual({
      hourOfDay: 9,
      dayOfWeek: 6,
      isWeekend: true,
    });
    // Sunday midnight.
    expect(deriveOccurrence("2025-03-02T00:00")).toEqual({
      hourOfDay: 0,
      dayOfWeek: 0,
      isWeekend: true,
    });
    // Monday morning.
    expect(deriveOccurrence("2025-03-03T08:15")).toEqual({
      hourOfDay: 8,
      dayOfWeek: 1,
      isWeekend: false,
    });
  });

  it("accepts an ISO timestamp with an explicit zone", () => {
    expect(parseOccurrence("2025-03-03T23:30:00Z")?.toISOString()).toBe(
      "2025-03-03T23:30:00.000Z",
    );
    // 01:30 at +02:00 is 23:30 UTC the previous day.
    expect(parseOccurrence("2025-03-04T01:30:00+02:00")?.toISOString()).toBe(
      "2025-03-03T23:30:00.000Z",
    );
  });

  it.each(["", "2025-03-03", "2025-03-03 23:30", "not-a-date", "2025-13-40T10:00"])(
    "rejects %j",
    (value) => {
      expect(parseOccurrence(value)).toBeNull();
      expect(deriveOccurrence(value)).toBeNull();
    },
  );
});

describe("input parsing", () => {
  it("converts dollars to integer cents", () => {
    expect(dollarsToCents("480")).toBe(48_000);
    expect(dollarsToCents("480.00")).toBe(48_000);
    expect(dollarsToCents(" $1,234.56 ")).toBe(123_456);
    expect(dollarsToCents("0.1")).toBe(10);
  });

  it.each(["", "-5", "12.345", "1e3", "abc", "$"])("rejects the amount %j", (value) => {
    expect(dollarsToCents(value)).toBeNull();
  });

  it("parses counts within the API bound", () => {
    expect(parseCount("0")).toBe(0);
    expect(parseCount(" 42 ")).toBe(42);
    expect(parseCount("1000000")).toBe(1_000_000);
    expect(parseCount("1000001")).toBeNull();
    expect(parseCount("-1")).toBeNull();
    expect(parseCount("1.5")).toBeNull();
  });

  it("parses finite z-scores", () => {
    expect(parseZscore("0")).toBe(0);
    expect(parseZscore("-2.5")).toBe(-2.5);
    expect(parseZscore("1.25")).toBe(1.25);
    expect(parseZscore("abc")).toBeNull();
    expect(parseZscore("")).toBeNull();
  });
});

describe("buildEvaluationRequest", () => {
  it("builds the complete wire context from the defaults", () => {
    const built = buildEvaluationRequest(DEFAULT_BUILDER_FORM, "pv_baseline");

    expect(built.ok).toBe(true);
    if (!built.ok) return;

    expect(built.request.policyVersionId).toBe("pv_baseline");
    const context = built.request.context;
    expect(Object.keys(context).sort()).toEqual(Object.keys(CONTEXT_KEYS).sort());
    expect(context).toMatchObject({
      transactionId: "hyp_0001",
      occurredAt: "2025-03-03T23:30:00.000Z",
      amountCents: 48_000,
      currency: "USD",
      hourOfDay: 23,
      dayOfWeek: 1,
      isWeekend: false,
      employeeDailySpendCents: 48_000,
      employeeMonthlySpendCents: 120_000,
      departmentMonthlySpendCents: 8_400_000,
      employeeCategoryMonthlySpendCents: 48_000,
      employeeTxnCount24h: 1,
      employeeTxnCount7d: 4,
      employeeMerchantTxnCount30d: 9,
      duplicateCount48h: 0,
      amountZscore: 0.4,
      approvedVendor: false,
      isNewMerchant: false,
      countryMismatch: false,
      isStory: false,
    });
    // The wire context is JSON-serializable: the date went out as ISO.
    expect(JSON.parse(JSON.stringify(built.request))).toEqual(built.request);
  });

  it("derives the time fields from the selected timestamp, not the host clock", () => {
    const built = buildEvaluationRequest(
      { ...DEFAULT_BUILDER_FORM, occurredAt: "2025-03-01T09:05" },
      "pv_baseline",
    );

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.context).toMatchObject({
      occurredAt: "2025-03-01T09:05:00.000Z",
      hourOfDay: 9,
      dayOfWeek: 6,
      isWeekend: true,
    });
  });

  it("reports every invalid input and builds nothing", () => {
    const built = buildEvaluationRequest(
      {
        ...DEFAULT_BUILDER_FORM,
        transactionId: "   ",
        occurredAt: "not-a-date",
        amount: "abc",
        employeeTxnCount24h: "-1",
        amountZscore: "x",
        currency: "",
      },
      "",
    );

    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.message).toContain("Policy version is required");
    expect(built.message).toContain("Transaction id is required");
    expect(built.message).toContain("Occurrence time must be a date and time (UTC)");
    expect(built.message).toContain("Amount must be a dollar amount");
    expect(built.message).toContain("Transactions in 24h must be a whole number");
    expect(built.message).toContain("Amount z-score must be a number");
    expect(built.message).toContain("Currency is required");
  });

  it("trims text attributes", () => {
    const built = buildEvaluationRequest(
      { ...DEFAULT_BUILDER_FORM, employeeName: "  Ada Lovelace  " },
      "  pv_baseline  ",
    );

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.policyVersionId).toBe("pv_baseline");
    expect(built.request.context.employeeName).toBe("Ada Lovelace");
  });
});
