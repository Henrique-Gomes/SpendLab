import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Metrics } from "@spendlab/domain/metrics";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import type { PolicyResponse, PolicyVersionResponse } from "@/lib/services/types";

/**
 * The policy list shows the stable policy name plus the active version's version
 * name/description, and the history table labels every row with its own version
 * name (`version-policy-metadata`). It has no policy-level rename action.
 */

vi.mock("@/lib/services", () => ({
  listPolicies: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import { listPolicies } from "@/lib/services";
import PoliciesPage from "@/app/policies/page";

const METRICS = { reviewRate: 0.579, badApprovalRate: 0.118 } as Metrics;

function version(
  versionNumber: number,
  status: "active" | "draft",
  name: string,
  description: string | null,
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
    metrics: status === "active" ? METRICS : null,
    createdAt: "2025-01-01T00:00:00.000Z",
  };
}

const POLICY: PolicyResponse = {
  id: "pol_corp_spend",
  name: "Corporate spend policy",
  activeVersionId: "pv_1",
  activeVersion: version(1, "active", "Baseline", "Baseline policy for corporate spend."),
  versions: [
    version(2, "draft", "Tighter cap", "Lowered the per-transaction cap."),
    version(1, "active", "Baseline", "Baseline policy for corporate spend."),
  ],
  createdAt: "2025-01-01T00:00:00.000Z",
};

describe("policy list version metadata", () => {
  it("shows the stable policy name with the active version name and description", async () => {
    vi.mocked(listPolicies).mockResolvedValue([POLICY]);
    const html = renderToStaticMarkup(await PoliciesPage());

    expect(html).toContain("Corporate spend policy");
    expect(html).toContain("Active version v1 · Baseline");
    expect(html).toContain("Baseline policy for corporate spend.");
    expect(html).toContain("Version name");
    expect(html).toContain("Tighter cap");
    expect(html).toContain("Lowered the per-transaction cap.");
    expect(html).not.toContain(">Rename</button>");
  });
});
