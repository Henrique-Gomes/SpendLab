/**
 * The fixed-form version editor's action surface (`save-and-activate-version`).
 *
 * The web workspace runs under the node environment (no DOM), so this is the
 * render half: both actions are on the page, neither starts disabled, and the copy
 * says that Save and Activate changes the live policy. The interaction half — the
 * confirmation, the endpoint/payload, the redirect, and the failure branches — is
 * `src/lib/policy-editor-action.test.ts`, which drives exactly what these buttons
 * call.
 */

import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import { PolicyEditor } from "@/components/policy-editor";

vi.mock("next/navigation", () => ({
  useRouter: vi.fn(() => ({ push: vi.fn(), refresh: vi.fn() })),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

function renderEditor(): string {
  return renderToStaticMarkup(
    <PolicyEditor
      policyId="pol_corp_spend"
      policyName="Corporate spend policy"
      versionNumber={2}
      status="draft"
      initialConfig={defaultPolicyConfig}
      initialVersionName="Tighter cap"
      initialVersionDescription="Lowered the per-transaction cap."
    />,
  );
}

describe("policy editor actions", () => {
  it("offers Save as new draft and Save and Activate side by side", () => {
    const html = renderEditor();

    expect(html).toContain(">Save as new draft</button>");
    expect(html).toContain(">Save and Activate</button>");
    // Both are enabled before anything is saved.
    expect(html).not.toContain('disabled=""');
  });

  it("explains that Save and Activate goes live and asks before archiving the active version", () => {
    const html = renderEditor();

    expect(html).toContain("Save and Activate makes this configuration the live policy immediately");
    expect(html).toContain("asks for confirmation");
    expect(html).toContain("the current active version is archived");
  });

  it("keeps the version metadata prefilled for the next version", () => {
    const html = renderEditor();

    expect(html).toContain('aria-label="Version name"');
    expect(html).toContain('value="Tighter cap"');
    expect(html).toContain("Lowered the per-transaction cap.");
    // The stable policy name is read-only context, not an input.
    expect(html).toContain("Stable policy name · set at creation/seed · read-only");
    expect(html).not.toContain('aria-label="Policy name"');
  });

  it("keeps the fixed configuration controls and the cancel link", () => {
    const html = renderEditor();

    for (const label of ["Limits", "Rules", "Denied categories", "Approved-vendor bypass"]) {
      expect(html, label).toContain(label);
    }
    expect(html).toContain('href="/policies/pol_corp_spend"');
  });
});
