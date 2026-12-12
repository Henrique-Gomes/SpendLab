import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Metrics } from "@spendlab/domain/metrics";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import type { PolicyResponse, PolicyVersionResponse } from "@/lib/services/types";

/**
 * The policy detail screen shows the stable policy name together with the active
 * version's version name/description, and every history row carries its own
 * version metadata. There is no policy-level Rename control
 * (`version-policy-metadata` removed it).
 *
 * The web workspace runs under the node environment (no DOM), so this is the
 * render half of the UI test: the page is rendered with the service read stubbed
 * and the markup is asserted. The save path is covered by
 * `src/lib/version-metadata.test.ts` (validation), `src/lib/client.test.ts`
 * (`postJson` through the same-origin path), and the e2e version-metadata step.
 */

vi.mock("@/lib/services", () => ({
  getPolicy: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("notFound");
  }),
  useRouter: vi.fn(() => ({ refresh: vi.fn() })),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import { getPolicy } from "@/lib/services";
import PolicyDetailPage from "@/app/policies/[id]/page";

const METRICS: Metrics = {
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
};

function version(
  versionNumber: number,
  status: "active" | "draft",
  metrics: Metrics | null,
  name = `Version ${versionNumber}`,
  description: string | null = null,
): PolicyVersionResponse {
  return {
    id: `pv_${versionNumber}`,
    policyId: "pol_corp_spend",
    version: versionNumber,
    name,
    description,
    config: defaultPolicyConfig,
    configHash: `hash-${versionNumber}`,
    status,
    metrics,
    createdAt: "2025-01-01T00:00:00.000Z",
  };
}

function policy(name: string): PolicyResponse {
  const active = version(
    1,
    "active",
    METRICS,
    "Baseline",
    "Baseline policy for corporate spend.",
  );
  return {
    id: "pol_corp_spend",
    name,
    activeVersionId: active.id,
    activeVersion: active,
    versions: [
      version(2, "draft", null, "Tighter cap", "Lowered the per-transaction cap."),
      active,
    ],
    createdAt: "2025-01-01T00:00:00.000Z",
  };
}

async function renderDetail(name = "Corporate spend policy"): Promise<string> {
  vi.mocked(getPolicy).mockResolvedValue(policy(name));
  const page = await PolicyDetailPage({ params: Promise.resolve({ id: "pol_corp_spend" }) });
  return renderToStaticMarkup(page);
}

describe("policy detail page version metadata", () => {
  it("renders the stable policy name as the page title", async () => {
    const html = await renderDetail("Corporate spend policy 2026");

    expect(html).toContain(
      '<h1 class="mt-2 text-3xl font-semibold tracking-tight text-slate-950 sm:text-4xl">Corporate spend policy 2026</h1>',
    );
    expect(html).not.toContain(">Corporate spend policy<");
  });

  it("shows the active version name and description with the stable policy name", async () => {
    const html = await renderDetail();

    expect(html).toContain("Active version v1 · Baseline");
    expect(html).toContain("Baseline policy for corporate spend.");
    expect(html).toContain("Version 1 · Baseline");
    expect(html).toContain("Version name");
    expect(html).toContain("Tighter cap");
    expect(html).toContain("Lowered the per-transaction cap.");
  });

  it("does not offer a policy-level rename control", async () => {
    const html = await renderDetail();

    expect(html).not.toContain(">Rename</button>");
    expect(html).not.toContain('aria-label="Rename policy"');
    expect(html).not.toContain('aria-label="Policy name"');
  });

  it("keeps the version history and activation controls", async () => {
    const html = await renderDetail();

    expect(html).toContain(">Activate</button>");
    expect(html).toContain("Versions");
    expect(html).toContain("v1");
    expect(html).toContain("v2");
    expect(html).toContain("hash-1");
    expect(html).toContain('href="/policies/pol_corp_spend/v/2"');
    expect(html).toContain('href="/policies/pol_corp_spend/compare"');
    expect(html).toContain('href="/simulator"');
  });
});
