import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Metrics } from "@spendlab/domain/metrics";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import type { PolicyResponse, PolicyVersionResponse } from "@/lib/services/types";

/**
 * The policy detail screen renders the stored name and offers the inline rename
 * control (`edit-policy-name`), without disturbing the existing version and
 * activation controls.
 *
 * The web workspace runs under the node environment (no DOM), so this is the
 * render half of the UI test: the page is rendered with the service read stubbed
 * and the markup is asserted. The control's own save path is covered by
 * `src/lib/policy-name.test.ts` (validation), `src/lib/client.test.ts`
 * (`patchJson` through the same-origin path), and the e2e rename step against
 * the live stack.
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
): PolicyVersionResponse {
  return {
    id: `pv_${versionNumber}`,
    policyId: "pol_corp_spend",
    version: versionNumber,
    config: defaultPolicyConfig,
    configHash: `hash-${versionNumber}`,
    status,
    metrics,
    note: null,
    createdAt: "2025-01-01T00:00:00.000Z",
  };
}

function policy(name: string): PolicyResponse {
  const active = version(1, "active", METRICS);
  return {
    id: "pol_corp_spend",
    name,
    description: "Baseline policy for corporate spend.",
    activeVersionId: active.id,
    activeVersion: active,
    versions: [version(2, "draft", null), active],
    createdAt: "2025-01-01T00:00:00.000Z",
  };
}

async function renderDetail(name: string): Promise<string> {
  vi.mocked(getPolicy).mockResolvedValue(policy(name));
  const page = await PolicyDetailPage({ params: Promise.resolve({ id: "pol_corp_spend" }) });
  return renderToStaticMarkup(page);
}

describe("policy detail page rename control", () => {
  it("renders the stored policy name as the page title", async () => {
    const html = await renderDetail("Corporate spend policy 2026");

    expect(html).toContain('<h1 class="mt-2 text-3xl font-semibold tracking-tight text-slate-950 sm:text-4xl">Corporate spend policy 2026</h1>');
    expect(html).not.toContain(">Corporate spend policy<");
  });

  it("offers the inline rename control in its read state", async () => {
    const html = await renderDetail("Corporate spend policy");

    expect(html).toContain('type="button"');
    expect(html).toContain(">Rename</button>");
    // Read state only: the input and the save/cancel pair appear after Edit.
    expect(html).not.toContain('aria-label="Policy name"');
    expect(html).not.toContain(">Save</button>");
    expect(html).not.toContain(">Cancel</button>");
  });

  it("keeps the version history and activation controls", async () => {
    const html = await renderDetail("Corporate spend policy");

    // The existing client behavior is intact: the draft offers Activate, the
    // active version does not.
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
