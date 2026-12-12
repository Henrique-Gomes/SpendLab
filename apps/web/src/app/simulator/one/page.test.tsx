import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PolicyContext } from "@spendlab/domain/evaluator";
import { evaluatePolicy } from "@spendlab/domain/evaluator";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import type { HypotheticalEvaluationView } from "@/lib/ui-types";

/**
 * Render-level check of the single-transaction builder
 * (`simulate-single-transaction`).
 *
 * The web workspace runs under the node environment, so these are static-markup
 * tests: the page is rendered with the default form and the result view is
 * rendered with a real evaluator decision. The form's own math and validation
 * are covered by `src/lib/simulator-builder.test.ts`; the live POST is covered by
 * the simopt route tests and the e2e script.
 */

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import SimulatorOnePage from "@/app/simulator/one/page";
import { BuilderResult } from "@/components/simulator-builder";

const CONTEXT: PolicyContext = {
  transactionId: "hyp_0001",
  occurredAt: new Date("2025-03-01T23:30:00.000Z"), // Saturday, after hours
  employeeId: "emp_001",
  employeeName: "Jordan Ellis",
  departmentId: "dep_engineering",
  departmentName: "Engineering",
  seniority: "senior",
  employeeCountry: "US",
  merchantId: "mer_001",
  merchantName: "Northwind Software",
  merchantCategory: "software",
  merchantCountry: "US",
  approvedVendor: true,
  amountCents: 48_000,
  currency: "USD",
  hourOfDay: 23,
  dayOfWeek: 6,
  isWeekend: true,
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

const RESULT: HypotheticalEvaluationView = {
  decision: evaluatePolicy(CONTEXT, defaultPolicyConfig),
  policyVersion: { id: "pv_baseline", version: 1, status: "active" },
};

describe("single-transaction builder page", () => {
  const html = renderToStaticMarkup(<SimulatorOnePage />);

  it("renders the policy version and derivation controls", () => {
    expect(html).toContain("Build one hypothetical transaction");
    expect(html).toContain("Policy and occurrence");
    expect(html).toContain("Policy version");
    expect(html).toContain('type="datetime-local"');
    expect(html).toContain("Occurrence time (UTC)");
    expect(html).toContain("Transaction id");
    expect(html).toContain('href="/simulator"');
  });

  it("renders every policy input", () => {
    for (const label of [
      "Amount (USD)",
      "Currency",
      "Employee id",
      "Employee name",
      "Department id",
      "Department name",
      "Seniority",
      "Employee country",
      "Merchant id",
      "Merchant name",
      "Merchant category",
      "Merchant country",
      "Approved vendor",
      "New merchant",
      "Country mismatch",
      "Story transaction",
      "Employee daily (USD)",
      "Employee monthly (USD)",
      "Department monthly (USD)",
      "Category monthly (USD)",
      "Transactions in 24h",
      "Transactions in 7d",
      "Merchant txns in 30d",
      "Duplicates in 48h",
      "Amount z-score",
    ]) {
      expect(html, label).toContain(label);
    }
  });

  it("shows the derived time fields for the default timestamp", () => {
    expect(html).toContain("Derived in UTC: 23:00 · Monday · weekday");
  });

  it("starts with no result and renders the in-memory note", () => {
    expect(html).toContain("Evaluate transaction");
    expect(html).toContain("No result yet");
    expect(html).toContain("No transaction, feature row, or result is stored.");
    expect(html).not.toContain("Hypothetical result");
  });
});

describe("single-transaction builder result", () => {
  const html = renderToStaticMarkup(<BuilderResult result={RESULT} />);

  it("renders the action, reason, and policy version", () => {
    expect(html).toContain("Hypothetical result");
    expect(html).toContain("review");
    expect(html).toContain("Per-transaction cap near cap: $480 of $500");
    expect(html).toContain("Policy version v1 (active)");
    expect(html).toContain("In memory only");
  });

  it("renders matched and suppressed hits", () => {
    expect(html).toContain("Matched hits");
    expect(html).toContain("Suppressed hits");
    // The near-cap limit is matched; the vendor bypass suppresses both reviews.
    expect(html).toContain("Per-transaction cap");
    expect(html).toContain("After hours");
    expect(html).toContain("Weekend purchase");
  });

  it("renders every check with its actual and threshold values", () => {
    expect(html).toContain("12 evaluated conditions");
    for (const label of [
      "Employee monthly cap",
      "Department monthly cap",
      "Employee category monthly cap",
      "Blocked category",
      "Foreign merchant",
      "New merchant",
      "Velocity",
      "Duplicate",
      "Amount outlier",
    ]) {
      expect(html, label).toContain(label);
    }
    expect(html).toContain("actual");
    expect(html).toContain("expected");
    // The dedicated suppressed card replaces the drawer's suppressed section.
    expect(html).not.toContain("Suppressed by exception");
  });
});
