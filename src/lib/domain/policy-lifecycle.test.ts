import { describe, expect, it } from "vitest";
import { POLICY_STATUS, decideActivation } from "./policy-lifecycle";

const version = (overrides: Partial<{ id: string; policyId: string; status: string }> = {}) => ({
  id: "pv_draft",
  policyId: "pol_1",
  status: POLICY_STATUS.draft,
  ...overrides,
});

describe("activation guard", () => {
  it("activates a draft from the same policy", () => {
    expect(
      decideActivation({ version: version(), policyId: "pol_1", activeVersionId: "pv_active" }),
    ).toEqual({ kind: "activate" });
  });

  it("is idempotent when the version is already active", () => {
    expect(
      decideActivation({
        version: version({ status: POLICY_STATUS.active }),
        policyId: "pol_1",
        activeVersionId: "pv_draft",
      }),
    ).toEqual({ kind: "already_active" });
  });

  it("rejects an archived version", () => {
    expect(
      decideActivation({
        version: version({ status: POLICY_STATUS.archived }),
        policyId: "pol_1",
        activeVersionId: "pv_active",
      }),
    ).toEqual({ kind: "not_draft" });
  });

  it("rejects an active status that does not match the policy pointer", () => {
    expect(
      decideActivation({
        version: version({ status: POLICY_STATUS.active }),
        policyId: "pol_1",
        activeVersionId: "pv_other",
      }),
    ).toEqual({ kind: "not_draft" });
  });

  it("rejects a version from another policy", () => {
    expect(
      decideActivation({
        version: version({ policyId: "pol_2" }),
        policyId: "pol_1",
        activeVersionId: null,
      }),
    ).toEqual({ kind: "wrong_policy" });
  });

  it("reports a missing version", () => {
    expect(
      decideActivation({ version: null, policyId: "pol_1", activeVersionId: null }),
    ).toEqual({ kind: "not_found" });
  });
});
