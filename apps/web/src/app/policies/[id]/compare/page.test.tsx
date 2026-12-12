import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PolicyDiff } from "@spendlab/domain/diff";
import type { Metrics } from "@spendlab/domain/metrics";
import type { PolicyConfig } from "@spendlab/domain/policy";
import type { PolicyCompareBody, PolicyResponse, PolicyVersionResponse } from "@/lib/services/types";

vi.mock("@/lib/services", () => ({
  getPolicy: vi.fn(),
  comparePolicyVersions: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("notFound");
  }),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import { comparePolicyVersions, getPolicy } from "@/lib/services";
import ComparePage from "@/app/policies/[id]/compare/page";

function metrics(overrides: Partial<Metrics> = {}): Metrics {
  return {
    total: 30_010,
    labeled: 30_010,
    unknown: 0,
    coverage: 1,
    allow: 10_814,
    review: 17_368,
    deny: 1_828,
    allowRate: 0.3603,
    reviewRate: 0.579,
    denyRate: 0.0609,
    badApprovals: 1_276,
    badApprovalRate: 0.118,
    badApprovalAmountCents: 39_693_700,
    reviewCostCents: 21_207_200,
    falseRejections: 15_072,
    falseRejectionRate: 0.5022,
    unnecessaryReviews: 14_988,
    unnecessaryReviewRate: 0.4994,
    reviewPrecision: 0.137,
    riskCatchRate: 0.7637,
    spendCoverage: 0.3564,
    approvedAmountCents: 165_387_600,
    totalAmountCents: 464_058_200,
    byCategory: [],
    topReasons: [],
    ...overrides,
  };
}

function version(
  versionNumber: number,
  status: "active" | "draft" | "archived",
  versionMetrics: Metrics | null,
  name = `Version ${versionNumber}`,
  description: string | null = null,
): PolicyVersionResponse {
  return {
    id: `pv_${versionNumber}`,
    policyId: "pol_corp_spend",
    version: versionNumber,
    name,
    description,
    config: {} as PolicyConfig,
    configHash: "hash",
    status,
    metrics: versionMetrics,
    createdAt: "2025-01-01T00:00:00.000Z",
  };
}

function policyBaseline(): Metrics {
  return metrics();
}

function policyTarget(): Metrics {
  return metrics({
    reviewRate: 0.6,
    badApprovalRate: 0.109,
    denyRate: 0.065,
    reviewCostCents: 21_327_200,
  });
}

async function renderCompare({
  from,
  to,
  diffs = [],
}: {
  from: Metrics | null;
  to: Metrics | null;
  diffs?: PolicyDiff[];
}): Promise<string> {
  const fromVersion = version(1, "active", from, "Baseline", "Baseline policy.");
  const toVersion = version(2, "draft", to, "Tighter cap", "Lowered the per-transaction cap.");
  const policy: PolicyResponse = {
    id: "pol_corp_spend",
    name: "Corporate spend policy",
    activeVersionId: "pv_1",
    activeVersion: fromVersion,
    versions: [toVersion, fromVersion],
    createdAt: "2025-01-01T00:00:00.000Z",
  };
  vi.mocked(getPolicy).mockResolvedValue(policy);
  vi.mocked(comparePolicyVersions).mockResolvedValue({
    from: {
      id: "pv_1",
      version: 1,
      name: "Baseline",
      description: "Baseline policy.",
      status: "active",
      metrics: from,
    },
    to: {
      id: "pv_2",
      version: 2,
      name: "Tighter cap",
      description: "Lowered the per-transaction cap.",
      status: "draft",
      metrics: to,
    },
    diffs,
  } satisfies PolicyCompareBody);

  const page = await ComparePage({
    params: Promise.resolve({ id: policy.id }),
    searchParams: Promise.resolve({ from: "1", to: "2" }),
  });
  return renderToStaticMarkup(page);
}

describe("compare page metric deltas", () => {
  it("renders increased, decreased, and unchanged deltas beside the existing columns", async () => {
    const html = await renderCompare({
      from: policyBaseline(),
      to: policyTarget(),
      diffs: [
        {
          path: "rules.afterHours",
          before: true,
          after: false,
          direction: "looser",
          label: "After hours",
        },
      ],
    });

    // The delta panel, its baseline/target columns, and every required sign.
    expect(html).toContain("Metric deltas");
    expect(html).toContain("Baseline v1 → target v2");
    expect(html).toContain("+2.1 pp vs baseline (57.9%)");
    expect(html).toContain("-0.9 pp vs baseline (11.8%)");
    expect(html).toContain("0.0 pp vs baseline (50.2%)");
    expect(html).toContain("+0.4 pp vs baseline (6.1%)");
    expect(html).toContain("+$1,200 (+0.6%) vs baseline ($212,072)");
    expect(html).toContain('data-metric="reviewRate" data-direction="up"');
    expect(html).toContain('data-metric="badApprovalRate" data-direction="down"');
    expect(html).toContain('data-metric="falseRejectionRate" data-direction="flat"');
    expect(html).toContain('data-metric="reviewCostCents" data-direction="up"');

    // The from/to labels carry the version metadata while the diff stays config-only.
    expect(html).toContain("From");
    expect(html).toContain("To");
    expect(html).toContain("v1 · Baseline");
    expect(html).toContain("v2 · Tighter cap");
    expect(html).toContain("Baseline policy.");
    expect(html).toContain("Lowered the per-transaction cap.");
    expect(html).toContain("$213,272");

    // The existing structural diff table stays.
    expect(html).toContain("Structural diff");
    expect(html).toContain("1 changed parameters");
    expect(html).toContain("After hours");
  });

  it("renders the missing state when only the target version has no metrics", async () => {
    const html = await renderCompare({ from: policyBaseline(), to: null });

    expect(html).toContain("Metric deltas unavailable");
    expect(html).toContain("v2 has no stored metrics");
    expect(html).not.toContain("pp vs baseline");
    expect(html).toContain("No metrics stored for this version.");
  });

  it("renders the missing state when neither version has metrics", async () => {
    const html = await renderCompare({ from: null, to: null });

    expect(html).toContain("Metric deltas unavailable");
    expect(html).toContain("Neither v1 nor v2 has stored metrics");
    expect(html).not.toContain("pp vs baseline");
  });
});
