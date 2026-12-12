import { describe, expect, it } from "vitest";
import type { ValidationIssue } from "../transactions/contract.js";
import { parseOutcomeRequest } from "./validate.js";

function observation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: "chargeback",
    outcome: "bad",
    riskType: "velocity",
    observedAt: "2025-04-14T10:32:00.000Z",
    ...overrides,
  };
}

function expectInvalid(body: unknown): ValidationIssue[] {
  const result = parseOutcomeRequest(body);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("unreachable");
  expect(result.code).toBe("INVALID_OUTCOME");
  return result.issues;
}

describe("parseOutcomeRequest", () => {
  it("accepts a minimal observation and parses the observed time", () => {
    const result = parseOutcomeRequest(observation());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.observation).toEqual({
      source: "chargeback",
      outcome: "bad",
      riskType: "velocity",
      observedAt: new Date("2025-04-14T10:32:00.000Z"),
      amountCents: null,
    });
  });

  it("accepts an optional amount and trims the vocabulary strings", () => {
    const result = parseOutcomeRequest(
      observation({
        source: " manager_override ",
        outcome: " clean ",
        riskType: "  none  ",
        amountCents: 4_200,
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.observation).toMatchObject({
      source: "manager_override",
      outcome: "clean",
      riskType: "none",
      amountCents: 4_200,
    });
  });

  it.each([
    ["null body", null],
    ["array body", []],
    ["string body", "outcome"],
    ["missing source", observation({ source: undefined })],
    ["missing outcome", observation({ outcome: undefined })],
    ["missing riskType", observation({ riskType: undefined })],
    ["missing observedAt", observation({ observedAt: undefined })],
  ])("rejects a malformed observation: %s", (_label, body) => {
    expect(expectInvalid(body).length).toBeGreaterThan(0);
  });

  it("rejects unknown fields", () => {
    const issues = expectInvalid(observation({ riskOutcome: "bad", transactionId: "txn_1" }));

    expect(issues.map((issue) => issue.field)).toEqual(["riskOutcome", "transactionId"]);
    expect(issues[0].message).toContain("unknown field");
  });

  it.each([
    ["derivation-only source", observation({ source: "assumed_clean" }), "source"],
    ["pending source", observation({ source: "pending" }), "source"],
    ["unknown outcome", observation({ outcome: "unknown" }), "outcome"],
    ["empty risk type", observation({ riskType: "   " }), "riskType"],
    ["risk type too long", observation({ riskType: "x".repeat(101) }), "riskType"],
    ["date-only observedAt", observation({ observedAt: "2025-04-14" }), "observedAt"],
    ["bad observedAt", observation({ observedAt: "yesterday" }), "observedAt"],
    ["zero amount", observation({ amountCents: 0 }), "amountCents"],
    ["negative amount", observation({ amountCents: -1 }), "amountCents"],
    ["fractional amount", observation({ amountCents: 10.5 }), "amountCents"],
    ["amount above int32", observation({ amountCents: 3_000_000_000 }), "amountCents"],
    ["amount as string", observation({ amountCents: "4200" }), "amountCents"],
  ])("rejects an invalid field: %s", (_label, body, field) => {
    const issues = expectInvalid(body);
    expect(issues[0].field).toBe(field);
  });

  it("accepts an explicit null amount", () => {
    const result = parseOutcomeRequest(observation({ amountCents: null }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.observation.amountCents).toBeNull();
  });

  it("reports every issue in one response", () => {
    const issues = expectInvalid({
      source: "nope",
      outcome: "unknown",
      riskType: "",
      observedAt: "bad",
    });

    expect(issues.map((issue) => issue.field)).toEqual([
      "source",
      "outcome",
      "riskType",
      "observedAt",
    ]);
  });
});
