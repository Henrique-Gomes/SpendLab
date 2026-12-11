import { describe, expect, it } from "vitest";
import { evaluateAction, evaluatePolicy, type PolicyContext } from "./evaluator";
import { defaultPolicyConfig, type PolicyConfig } from "./policy";

function context(overrides: Partial<PolicyContext> = {}): PolicyContext {
  return {
    transactionId: "txn_test",
    occurredAt: new Date("2025-03-03T12:00:00Z"),
    employeeId: "emp_test",
    employeeName: "Test Employee",
    departmentId: "dep_test",
    departmentName: "Test",
    seniority: "IC",
    employeeCountry: "US",
    merchantId: "mer_test",
    merchantName: "Test Merchant",
    merchantCategory: "software",
    merchantCountry: "US",
    approvedVendor: false,
    amountCents: 1_000,
    currency: "USD",
    hourOfDay: 12,
    dayOfWeek: 1,
    isWeekend: false,
    employeeDailySpendCents: 1_000,
    employeeMonthlySpendCents: 1_000,
    departmentMonthlySpendCents: 1_000,
    employeeCategoryMonthlySpendCents: 1_000,
    employeeTxnCount24h: 0,
    employeeTxnCount7d: 0,
    employeeMerchantTxnCount30d: 0,
    duplicateCount48h: 0,
    amountZscore: 0,
    isNewMerchant: false,
    countryMismatch: false,
    isStory: false,
    ...overrides,
  };
}

function quietConfig(): PolicyConfig {
  const config = structuredClone(defaultPolicyConfig);
  config.rules.afterHours = false;
  config.rules.weekend = false;
  config.rules.foreignMerchant = false;
  config.rules.newMerchant = false;
  config.rules.velocity.enabled = false;
  config.rules.duplicate.enabled = false;
  config.rules.outlier.enabled = false;
  config.categories.blocked = [];
  return config;
}

describe("policy evaluator", () => {
  it("reviews a near-cap transaction", () => {
    const config = quietConfig();
    const decision = evaluatePolicy(
      context({
        amountCents: 48_000,
        employeeDailySpendCents: 48_000,
        employeeMonthlySpendCents: 48_000,
        departmentMonthlySpendCents: 48_000,
        employeeCategoryMonthlySpendCents: 48_000,
      }),
      config,
    );
    expect(decision.action).toBe("review");
    expect(decision.primary?.id).toBe("limit.per_transaction");
  });

  it("denies above a limit and keeps severity max", () => {
    const config = quietConfig();
    config.rules.afterHours = true;
    const decision = evaluatePolicy(
      context({
        amountCents: 51_000,
        hourOfDay: 23,
        employeeMonthlySpendCents: 51_000,
        employeeCategoryMonthlySpendCents: 51_000,
        departmentMonthlySpendCents: 51_000,
      }),
      config,
    );
    expect(decision.action).toBe("deny");
    expect(decision.matched.some((hit) => hit.severity === "deny")).toBe(true);
  });

  it("blocks a denied category", () => {
    const config = quietConfig();
    config.categories.blocked = ["gambling"];
    const decision = evaluatePolicy(context({ merchantCategory: "gambling" }), config);
    expect(decision.action).toBe("deny");
    expect(decision.primary?.id).toBe("rule.blocked_category");
  });

  it("suppresses time and merchant reviews for approved vendors", () => {
    const config = structuredClone(defaultPolicyConfig);
    const decision = evaluatePolicy(
      context({
        amountCents: 10_000,
        hourOfDay: 23,
        countryMismatch: true,
        merchantCountry: "GB",
        isNewMerchant: true,
        approvedVendor: true,
      }),
      config,
    );
    expect(decision.action).toBe("allow");
    expect(decision.suppressed.length).toBeGreaterThan(0);
  });

  it("keeps the fast action path consistent with the full evaluator", () => {
    const cases: PolicyContext[] = [
      context(),
      context({ amountCents: 48_000, employeeMonthlySpendCents: 48_000, employeeCategoryMonthlySpendCents: 48_000, departmentMonthlySpendCents: 48_000 }),
      context({ hourOfDay: 23, isWeekend: true, countryMismatch: true }),
      context({ merchantCategory: "crypto" }),
      context({ amountCents: 99_000, employeeMonthlySpendCents: 99_000 }),
    ];
    const config = defaultPolicyConfig;
    for (const item of cases) {
      expect(evaluateAction(item, config)).toBe(evaluatePolicy(item, config).action);
    }
  });

  it("ignores outcome labels and risk-score fields passed alongside the policy inputs", () => {
    const config = quietConfig();
    config.rules.afterHours = true;
    const base = context({ amountCents: 48_000, hourOfDay: 23, isWeekend: true, countryMismatch: true });
    const labelAndScore = {
      ...base,
      expectedAction: "deny",
      riskOutcome: "bad",
      riskType: "blocked_category",
      outcomeSource: "audit_finding",
      labelMaturedAt: new Date("2025-06-01T12:00:00Z"),
      riskScore: 99,
      riskEngineVersion: "risk-engine-sim@1",
      riskScoreAsOf: base.occurredAt,
    } as unknown as PolicyContext;

    expect(evaluatePolicy(labelAndScore, config)).toEqual(evaluatePolicy(base, config));
    expect(evaluateAction(labelAndScore, config)).toBe(evaluateAction(base, config));
  });
});
