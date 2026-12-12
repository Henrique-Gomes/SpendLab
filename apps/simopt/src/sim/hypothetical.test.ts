/**
 * Hypothetical evaluation schema and service (`simulate-single-transaction`).
 *
 * The contract under test:
 *
 * - the schema accepts exactly a complete `PolicyContext` — every evaluator input
 *   is required, and a missing one is a 400;
 * - occurrence time is an ISO string on the wire and a `Date` in memory, while
 *   `hourOfDay`, `dayOfWeek`, and `isWeekend` are the UTC derivation the builder
 *   sends (`@spendlab/domain/features#timeFeatures`);
 * - outcome labels and risk-engine fields are rejected, not read.
 *
 * `CONTEXT` is typed `PolicyContext`, so a field added to the evaluator's type
 * without the schema (or vice versa) fails this file's type-check before the
 * runtime assertions run.
 */

import type { z } from "zod";
import { describe, expect, it, vi } from "vitest";
import type { PolicyContext } from "@spendlab/domain/evaluator";
import { timeFeatures } from "@spendlab/domain/features";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import type { PolicyVersionRow } from "../policies/types.js";
import {
  evaluateHypothetical,
  hypotheticalEvaluationSchema,
  policyContextSchema,
} from "./hypothetical.js";

/** Saturday 2025-03-01, 23:30 UTC: after hours and on a weekend. */
const OCCURRED_AT = new Date("2025-03-01T23:30:00.000Z");
const TIME = timeFeatures(OCCURRED_AT);

const CONTEXT: PolicyContext = {
  transactionId: "hyp_1",
  occurredAt: OCCURRED_AT,
  employeeId: "emp_1",
  employeeName: "Hypothetical Employee",
  departmentId: "dep_1",
  departmentName: "Hypothetical Department",
  seniority: "senior",
  employeeCountry: "US",
  merchantId: "mer_1",
  merchantName: "Hypothetical Merchant",
  merchantCategory: "software",
  merchantCountry: "US",
  approvedVendor: false,
  amountCents: 48_000,
  currency: "USD",
  ...TIME,
  employeeDailySpendCents: 48_000,
  employeeMonthlySpendCents: 120_000,
  departmentMonthlySpendCents: 8_400_000,
  employeeCategoryMonthlySpendCents: 48_000,
  employeeTxnCount24h: 1,
  employeeTxnCount7d: 4,
  employeeMerchantTxnCount30d: 9,
  duplicateCount48h: 0,
  amountZscore: 0.4,
  isNewMerchant: false,
  countryMismatch: false,
  isStory: false,
};

/** The wire shape: the same context with the occurrence time as an ISO string. */
const WIRE_CONTEXT: z.input<typeof policyContextSchema> = {
  ...CONTEXT,
  occurredAt: OCCURRED_AT.toISOString(),
};

const VERSION: PolicyVersionRow = {
  id: "pv_baseline",
  version: 1,
  status: "active",
  config: defaultPolicyConfig,
};

function makePolicies(version: PolicyVersionRow | null = VERSION) {
  return { getVersion: vi.fn(async () => version) };
}

describe("policyContextSchema", () => {
  it("accepts a complete context and parses the occurrence time", () => {
    const parsed = policyContextSchema.parse(WIRE_CONTEXT);

    expect(parsed.occurredAt).toBeInstanceOf(Date);
    expect(parsed.occurredAt.toISOString()).toBe(OCCURRED_AT.toISOString());
    // Every evaluator input survives the parse; strictObject rejects extras, so
    // the key sets must be identical.
    expect(Object.keys(parsed).sort()).toEqual(Object.keys(CONTEXT).sort());
    expect(parsed).toMatchObject(CONTEXT);
  });

  it("requires every evaluator input", () => {
    const base = { ...WIRE_CONTEXT } as Record<string, unknown>;
    for (const key of Object.keys(base)) {
      const missing = { ...base };
      delete missing[key];
      expect(policyContextSchema.safeParse(missing).success, `missing ${key}`).toBe(false);
    }
  });

  it.each([
    "riskOutcome",
    "riskType",
    "outcomeSource",
    "labelMaturedAt",
    "riskScore",
    "riskEngineVersion",
    "riskScoreAsOf",
    "featureVersion",
    "createdAt",
  ])("rejects the non-evaluator field %s", (field) => {
    const result = policyContextSchema.safeParse({
      ...WIRE_CONTEXT,
      [field]: field === "riskScore" ? 91 : "ignored",
    });

    expect(result.success).toBe(false);
    // strictObject reports the extra key as `unrecognized_keys`, with the path
    // at the object that held it.
    const extraKeys =
      result.error?.issues.flatMap((issue) =>
        issue.code === "unrecognized_keys" ? issue.keys : [],
      ) ?? [];
    expect(extraKeys).toContain(field);
  });

  it.each([
    ["occurredAt", "2025-03-01"],
    ["occurredAt", "not-a-date"],
    ["hourOfDay", 24],
    ["dayOfWeek", 7],
    ["amountCents", -1],
    ["amountCents", 10.5],
    ["employeeTxnCount24h", -1],
    ["employeeName", ""],
  ] as const)("rejects %s = %j", (field, value) => {
    const result = policyContextSchema.safeParse({ ...WIRE_CONTEXT, [field]: value });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual([field]);
  });

  it("derives the time fields the evaluator reads in UTC", () => {
    expect(TIME).toEqual({ hourOfDay: 23, dayOfWeek: 6, isWeekend: true });
    expect(timeFeatures(new Date("2025-03-03T09:15:00.000Z"))).toEqual({
      hourOfDay: 9,
      dayOfWeek: 1,
      isWeekend: false,
    });
    // The schema takes the derived values as part of the complete context.
    expect(policyContextSchema.safeParse({ ...WIRE_CONTEXT, ...TIME }).success).toBe(true);
  });
});

describe("hypotheticalEvaluationSchema", () => {
  it("accepts exactly { policyVersionId, context }", () => {
    const parsed = hypotheticalEvaluationSchema.safeParse({
      policyVersionId: "pv_baseline",
      context: WIRE_CONTEXT,
    });

    expect(parsed.success).toBe(true);
    expect(parsed.data?.context.occurredAt).toBeInstanceOf(Date);
  });

  it.each([
    { payload: {}, why: "an empty body" },
    { payload: { policyVersionId: "", context: WIRE_CONTEXT }, why: "an empty version id" },
    {
      payload: { policyVersionId: "pv_baseline", context: { ...WIRE_CONTEXT, amountCents: undefined } },
      why: "no amount",
    },
    {
      payload: { policyVersionId: "pv_baseline", context: WIRE_CONTEXT, riskOutcome: "bad" },
      why: "a top-level label",
    },
    {
      payload: { policyVersionId: "pv_baseline", context: { ...WIRE_CONTEXT, riskScore: 91 } },
      why: "a nested score",
    },
  ])("rejects $why", ({ payload }) => {
    expect(hypotheticalEvaluationSchema.safeParse(payload).success).toBe(false);
  });
});

describe("evaluateHypothetical", () => {
  it("evaluates the context under the selected policy version with every check", async () => {
    const policies = makePolicies();
    const result = await evaluateHypothetical(
      { policyVersionId: "pv_baseline", context: CONTEXT },
      { policies },
    );

    expect(policies.getVersion).toHaveBeenCalledWith("pv_baseline");
    expect(result.policyVersion).toEqual({ id: "pv_baseline", version: 1, status: "active" });

    // Four limits plus eight rules: the full explanation.
    expect(result.decision.evaluations).toHaveLength(12);
    expect(result.decision.evaluations.map((evaluation) => evaluation.id)).toEqual([
      "limit.per_transaction",
      "limit.employee_monthly",
      "limit.department_monthly",
      "limit.employee_category_monthly",
      "rule.blocked_category",
      "rule.after_hours",
      "rule.weekend",
      "rule.foreign_merchant",
      "rule.new_merchant",
      "rule.velocity",
      "rule.duplicate",
      "rule.outlier",
    ]);

    // $480 is inside the near-cap band of the $500 per-transaction cap, and the
    // derived Saturday 23:30 fires the after-hours and weekend rules.
    expect(result.decision.action).toBe("review");
    expect(result.decision.reviewTier).toBe("manager");
    expect(result.decision.matched.map((hit) => hit.id)).toEqual([
      "limit.per_transaction",
      "rule.after_hours",
      "rule.weekend",
    ]);
    expect(result.decision.suppressed).toEqual([]);
    expect(result.decision.reason).toBe("Per-transaction cap near cap: $480 of $500");
  });

  it("is deterministic and reads only the policy version store", async () => {
    const policies = makePolicies();
    const first = await evaluateHypothetical(
      { policyVersionId: "pv_baseline", context: CONTEXT },
      { policies },
    );
    const second = await evaluateHypothetical(
      { policyVersionId: "pv_baseline", context: CONTEXT },
      { policies },
    );

    expect(second).toEqual(first);
    expect(policies.getVersion).toHaveBeenCalledTimes(2);
  });

  it("rejects an unknown policy version", async () => {
    const policies = makePolicies(null);

    await expect(
      evaluateHypothetical({ policyVersionId: "pv_missing", context: CONTEXT }, { policies }),
    ).rejects.toThrow("POLICY_VERSION_NOT_FOUND");
  });

  it("suppresses the approved-vendor reviews in the same decision path", async () => {
    const policies = makePolicies();
    const result = await evaluateHypothetical(
      { policyVersionId: "pv_baseline", context: { ...CONTEXT, approvedVendor: true } },
      { policies },
    );

    expect(result.decision.action).toBe("review");
    expect(result.decision.suppressed.map((hit) => hit.id)).toEqual([
      "rule.after_hours",
      "rule.weekend",
    ]);
    // The near-cap limit is not suppressible and remains the primary hit.
    expect(result.decision.primary?.id).toBe("limit.per_transaction");
  });
});
