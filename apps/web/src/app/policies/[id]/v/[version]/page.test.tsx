import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import type { PolicyResponse, PolicyVersionResponse } from "@/lib/services/types";

/**
 * The fixed-form version editor carries the version metadata: the opened
 * version's name/description are prefilled, the stable policy name is read-only
 * context, and saving creates a new named version (`version-policy-metadata`).
 */

vi.mock("@/lib/services", () => ({
  getPolicy: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("notFound");
  }),
  useRouter: vi.fn(() => ({ refresh: vi.fn(), push: vi.fn() })),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import { getPolicy } from "@/lib/services";
import PolicyVersionPage from "@/app/policies/[id]/v/[version]/page";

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
    metrics: null,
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

async function renderVersionPage(versionNumber: string): Promise<string> {
  vi.mocked(getPolicy).mockResolvedValue(POLICY);
  const page = await PolicyVersionPage({
    params: Promise.resolve({ id: "pol_corp_spend", version: versionNumber }),
  });
  return renderToStaticMarkup(page);
}

describe("policy version editor page", () => {
  it("prefills the opened version's metadata above the limits and rules", async () => {
    const html = await renderVersionPage("2");

    expect(html).toContain("Corporate spend policy · v2");
    expect(html).toContain(
      '<h1 class="mt-2 text-3xl font-semibold tracking-tight text-slate-950 sm:text-4xl">Tighter cap</h1>',
    );
    expect(html).toContain("Version details");
    expect(html).toContain("Name this version");
    expect(html).toContain('aria-label="Version name"');
    expect(html).toContain('value="Tighter cap"');
    expect(html).toContain('aria-label="Version description"');
    expect(html).toContain("Lowered the per-transaction cap.");
    expect(html).toContain("Save as new draft");
    expect(html).toContain("Save and Activate");
  });

  it("shows the stable policy name as read-only context", async () => {
    const html = await renderVersionPage("1");

    expect(html).toContain("Corporate spend policy");
    expect(html).toContain("Stable policy name · set at creation/seed · read-only");
    // The stable name is not an editable input: the only name field is the
    // version name.
    expect(html).toContain('aria-label="Version name"');
    expect(html).not.toContain('aria-label="Policy name"');
  });

  it("keeps the fixed configuration controls and the activation action", async () => {
    const html = await renderVersionPage("2");

    for (const label of [
      "Limits",
      "Caps and review bands",
      "Rules",
      "Review triggers",
      "Denied categories",
      "Approved-vendor bypass",
    ]) {
      expect(html, label).toContain(label);
    }
    expect(html).toContain(">Activate</button>");
    expect(html).toContain('href="/policies/pol_corp_spend"');
  });
});
