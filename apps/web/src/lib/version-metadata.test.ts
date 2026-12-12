import { describe, expect, it } from "vitest";
import {
  VERSION_DESCRIPTION_MAX_LENGTH,
  VERSION_NAME_MAX_LENGTH,
  checkVersionDescription,
  checkVersionName,
} from "./version-metadata";

/**
 * The browser-side half of the version-metadata contract.
 *
 * The service rule is `versionNameSchema` / `versionDescriptionSchema` in
 * `apps/simopt/src/policies/service.ts`: trim, then require 1–80 characters for
 * the name and at most 500 for the optional description. These cases are the same
 * boundaries, so the editor's validation and the API's answer cannot disagree.
 */
describe("checkVersionName", () => {
  it("accepts a name and trims surrounding whitespace", () => {
    expect(checkVersionName("  Tighter cap  ")).toEqual({ ok: true, name: "Tighter cap" });
  });

  it("accepts a single character", () => {
    expect(checkVersionName("x")).toEqual({ ok: true, name: "x" });
  });

  it("accepts exactly 80 characters", () => {
    const name = "n".repeat(VERSION_NAME_MAX_LENGTH);
    expect(checkVersionName(name)).toEqual({ ok: true, name });
  });

  it("accepts 80 characters after trimming", () => {
    const name = "n".repeat(VERSION_NAME_MAX_LENGTH);
    expect(checkVersionName(`  ${name}  `)).toEqual({ ok: true, name });
  });

  it("rejects an empty name", () => {
    const check = checkVersionName("");
    expect(check.ok).toBe(false);
    expect(check.ok ? "" : check.error).toBe("Enter a version name.");
  });

  it("rejects a whitespace-only name", () => {
    const check = checkVersionName("   \t ");
    expect(check.ok).toBe(false);
    expect(check.ok ? "" : check.error).toBe("Enter a version name.");
  });

  it("rejects a name longer than 80 characters after trimming", () => {
    const check = checkVersionName(`  ${"n".repeat(VERSION_NAME_MAX_LENGTH + 1)}  `);
    expect(check.ok).toBe(false);
    expect(check.ok ? "" : check.error).toBe("Use 80 characters or fewer (81 so far).");
  });
});

describe("checkVersionDescription", () => {
  it("trims a description", () => {
    expect(checkVersionDescription("  Lower the per-transaction cap.  ")).toEqual({
      ok: true,
      description: "Lower the per-transaction cap.",
    });
  });

  it("stores an empty description as null", () => {
    expect(checkVersionDescription("")).toEqual({ ok: true, description: null });
    expect(checkVersionDescription("   \t ")).toEqual({ ok: true, description: null });
  });

  it("accepts exactly 500 characters", () => {
    const description = "d".repeat(VERSION_DESCRIPTION_MAX_LENGTH);
    expect(checkVersionDescription(description)).toEqual({ ok: true, description });
  });

  it("rejects more than 500 characters after trimming", () => {
    const check = checkVersionDescription(`  ${"d".repeat(VERSION_DESCRIPTION_MAX_LENGTH + 1)}  `);
    expect(check.ok).toBe(false);
    expect(check.ok ? "" : check.error).toBe("Use 500 characters or fewer (501 so far).");
  });
});
