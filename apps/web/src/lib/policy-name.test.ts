import { describe, expect, it } from "vitest";
import { POLICY_NAME_MAX_LENGTH, checkPolicyName } from "./policy-name";

/**
 * The browser-side half of the policy-name contract (`edit-policy-name`).
 *
 * The service rule is `policyNameSchema` in `apps/simopt/src/policies/service.ts`:
 * trim, then require 1–80 characters. These cases are the same boundaries, so
 * the control's validation and the API's answer cannot disagree.
 */
describe("checkPolicyName", () => {
  it("accepts a name and trims surrounding whitespace", () => {
    expect(checkPolicyName("  Corporate spend policy 2026  ")).toEqual({
      ok: true,
      name: "Corporate spend policy 2026",
    });
  });

  it("accepts a single character", () => {
    expect(checkPolicyName("x")).toEqual({ ok: true, name: "x" });
  });

  it("accepts exactly 80 characters", () => {
    const name = "n".repeat(POLICY_NAME_MAX_LENGTH);
    expect(checkPolicyName(name)).toEqual({ ok: true, name });
  });

  it("accepts 80 characters after trimming", () => {
    const name = "n".repeat(POLICY_NAME_MAX_LENGTH);
    expect(checkPolicyName(`  ${name}  `)).toEqual({ ok: true, name });
  });

  it("rejects an empty name", () => {
    const check = checkPolicyName("");
    expect(check.ok).toBe(false);
    expect(check.ok ? "" : check.error).toBe("Enter a policy name.");
  });

  it("rejects a whitespace-only name", () => {
    const check = checkPolicyName("   \t ");
    expect(check.ok).toBe(false);
    expect(check.ok ? "" : check.error).toBe("Enter a policy name.");
  });

  it("rejects a name longer than 80 characters after trimming", () => {
    const check = checkPolicyName(`  ${"n".repeat(POLICY_NAME_MAX_LENGTH + 1)}  `);
    expect(check.ok).toBe(false);
    expect(check.ok ? "" : check.error).toBe("Use 80 characters or fewer (81 so far).");
  });
});
