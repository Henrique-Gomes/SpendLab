/**
 * The fixed-form editor's two save actions (`save-and-activate-version`).
 *
 * The web workspace runs under the node environment (no DOM), so the interaction
 * half of the editor is this module: `runVersionAction` is exactly what the two
 * buttons call, with `window.confirm`, `postJson`, and the router injected. The
 * cases pin the contract the requirement depends on — confirmation and the new
 * active page for Save and Activate, the unchanged draft path and redirect, the
 * shared `{ config, name, description }` payload, and no navigation on failure.
 */

import { describe, expect, it, vi } from "vitest";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import { ApiError } from "@/lib/client";
import {
  ACTIVATE_CONFIRMATION,
  buildVersionPayload,
  runVersionAction,
  versionActionConfirmation,
  versionActionPath,
  versionActionRedirect,
  versionActionState,
  type SavedVersion,
  type VersionSavePayload,
  type VersionSaveResponse,
} from "@/lib/policy-editor-action";

const POLICY_ID = "pol_corp_spend";

function savedVersion(overrides: Partial<SavedVersion> = {}): SavedVersion {
  return {
    id: "pv_new",
    version: 4,
    status: "active",
    name: "Live cap",
    description: "Applied to the live policy.",
    ...overrides,
  };
}

interface Harness {
  confirm: (message: string) => boolean;
  post: (path: string, payload: VersionSavePayload) => Promise<VersionSaveResponse>;
  navigate: (path: string) => void;
  confirmMock: ReturnType<typeof vi.fn>;
  postMock: ReturnType<typeof vi.fn>;
  navigateMock: ReturnType<typeof vi.fn>;
}

function harness(
  options: {
    confirmed?: boolean;
    response?: VersionSaveResponse;
    error?: unknown;
  } = {},
): Harness {
  const confirmMock = vi.fn((_message: string): boolean => options.confirmed ?? true);
  const postMock = vi.fn(
    async (_path: string, _payload: VersionSavePayload): Promise<VersionSaveResponse> => {
      if (options.error !== undefined) {
        throw options.error;
      }
      return options.response ?? { version: savedVersion() };
    },
  );
  const navigateMock = vi.fn((_path: string): void => {});
  return {
    confirm: confirmMock,
    post: postMock,
    navigate: navigateMock,
    confirmMock,
    postMock,
    navigateMock,
  };
}

/** The parameters every case shares; each case varies mode and metadata. */
function params(
  test: Harness,
  overrides: Partial<Parameters<typeof runVersionAction>[0]> = {},
): Parameters<typeof runVersionAction>[0] {
  return {
    policyId: POLICY_ID,
    mode: "activate",
    config: defaultPolicyConfig,
    versionName: "Live cap",
    versionDescription: "",
    confirm: test.confirm,
    post: test.post,
    navigate: test.navigate,
    ...overrides,
  };
}

describe("versionActionPath", () => {
  it("maps each action to its endpoint", () => {
    expect(versionActionPath(POLICY_ID, "draft")).toBe("/api/policies/pol_corp_spend/versions");
    expect(versionActionPath(POLICY_ID, "activate")).toBe(
      "/api/policies/pol_corp_spend/versions/activate",
    );
    expect(versionActionPath("pol/with space", "draft")).toBe(
      "/api/policies/pol%2Fwith%20space/versions",
    );
  });
});

describe("versionActionRedirect", () => {
  it("shows the new active version for Save and Activate and the policy for a draft", () => {
    expect(versionActionRedirect(POLICY_ID, "activate", savedVersion({ version: 4 }))).toBe(
      "/policies/pol_corp_spend/v/4",
    );
    expect(versionActionRedirect(POLICY_ID, "draft", savedVersion({ version: 4 }))).toBe(
      "/policies/pol_corp_spend",
    );
  });
});

describe("versionActionConfirmation", () => {
  it("asks before Save and Activate and never before a draft", () => {
    expect(versionActionConfirmation("activate")).toBe(ACTIVATE_CONFIRMATION);
    expect(ACTIVATE_CONFIRMATION).toContain("archived");
    expect(versionActionConfirmation("draft")).toBeNull();
  });
});

describe("versionActionState", () => {
  it("labels each action and disables both while either is saving", () => {
    expect(versionActionState("draft", null)).toEqual({
      label: "Save as new draft",
      disabled: false,
    });
    expect(versionActionState("activate", null)).toEqual({
      label: "Save and Activate",
      disabled: false,
    });
    expect(versionActionState("activate", "activate")).toEqual({
      label: "Activating…",
      disabled: true,
    });
    // The draft action is disabled too while Save and Activate is in flight.
    expect(versionActionState("draft", "activate").disabled).toBe(true);
    expect(versionActionState("draft", "draft")).toEqual({
      label: "Saving draft…",
      disabled: true,
    });
  });
});

describe("buildVersionPayload", () => {
  it("builds the version-create body with trimmed metadata", () => {
    const built = buildVersionPayload(defaultPolicyConfig, "  Live cap  ", "  Live policy.  ");

    expect(built).toEqual({
      ok: true,
      payload: {
        config: defaultPolicyConfig,
        name: "Live cap",
        description: "Live policy.",
      },
    });
  });

  it("sends an empty description as null", () => {
    const built = buildVersionPayload(defaultPolicyConfig, "Live cap", "   ");

    expect(built.ok && built.payload.description).toBeNull();
  });

  it("rejects a missing or over-long version name", () => {
    expect(buildVersionPayload(defaultPolicyConfig, "   ", "")).toEqual({
      ok: false,
      field: "name",
      error: "Enter a version name.",
    });
    const long = buildVersionPayload(defaultPolicyConfig, "n".repeat(81), "");
    expect(long).toMatchObject({ ok: false, field: "name" });
    expect(long.ok ? "" : long.error).toContain("80 characters or fewer");
  });

  it("rejects an over-long description", () => {
    const built = buildVersionPayload(defaultPolicyConfig, "Live", "d".repeat(501));

    expect(built).toMatchObject({ ok: false, field: "description" });
    expect(built.ok ? "" : built.error).toContain("500 characters or fewer");
  });
});

describe("runVersionAction: Save and Activate", () => {
  it("confirms, posts the same version-create payload to the activate endpoint, and opens the new version", async () => {
    const test = harness({ response: { version: savedVersion({ version: 4 }) } });

    const outcome = await runVersionAction(
      params(test, {
        versionName: "  Live cap  ",
        versionDescription: "  Applied to the live policy.  ",
      }),
    );

    expect(outcome).toEqual({ kind: "saved", version: savedVersion({ version: 4 }) });
    expect(test.confirmMock).toHaveBeenCalledWith(ACTIVATE_CONFIRMATION);
    expect(test.postMock).toHaveBeenCalledTimes(1);
    expect(test.postMock).toHaveBeenCalledWith(
      "/api/policies/pol_corp_spend/versions/activate",
      {
        config: defaultPolicyConfig,
        name: "Live cap",
        description: "Applied to the live policy.",
      },
    );
    expect(test.navigateMock).toHaveBeenCalledWith("/policies/pol_corp_spend/v/4");
  });

  it("posts nothing when the confirmation is cancelled", async () => {
    const test = harness({ confirmed: false });

    const outcome = await runVersionAction(params(test));

    expect(outcome).toEqual({ kind: "cancelled" });
    expect(test.postMock).not.toHaveBeenCalled();
    expect(test.navigateMock).not.toHaveBeenCalled();
  });

  it("shows the service error and stays on the editor", async () => {
    const test = harness({
      error: new ApiError("control store unavailable", 503, "STORE_UNAVAILABLE"),
    });

    const outcome = await runVersionAction(params(test));

    expect(outcome).toEqual({ kind: "failed", error: "control store unavailable" });
    expect(test.navigateMock).not.toHaveBeenCalled();
  });

  it("shows a transport message and stays on the editor when the request cannot be made", async () => {
    const test = harness({ error: new TypeError("fetch failed") });

    const outcome = await runVersionAction(params(test));

    expect(outcome).toEqual({ kind: "failed", error: "Could not reach the server." });
    expect(test.navigateMock).not.toHaveBeenCalled();
  });

  it("rejects invalid metadata before asking for confirmation or posting", async () => {
    const test = harness();

    const outcome = await runVersionAction(params(test, { versionName: "   " }));

    expect(outcome).toEqual({ kind: "invalid", field: "name", error: "Enter a version name." });
    expect(test.confirmMock).not.toHaveBeenCalled();
    expect(test.postMock).not.toHaveBeenCalled();
    expect(test.navigateMock).not.toHaveBeenCalled();
  });

  it("does not navigate when the response carries no version", async () => {
    const test = harness({ response: {} as VersionSaveResponse });

    const outcome = await runVersionAction(params(test));

    expect(outcome.kind).toBe("failed");
    expect(test.navigateMock).not.toHaveBeenCalled();
  });
});

describe("runVersionAction: Save as new draft", () => {
  it("posts to the draft endpoint without confirmation and keeps the existing redirect", async () => {
    const test = harness({ response: { version: savedVersion({ version: 4, status: "draft" }) } });

    const outcome = await runVersionAction(
      params(test, { mode: "draft", versionName: "Draft cap" }),
    );

    expect(outcome.kind).toBe("saved");
    expect(test.confirmMock).not.toHaveBeenCalled();
    expect(test.postMock).toHaveBeenCalledWith("/api/policies/pol_corp_spend/versions", {
      config: defaultPolicyConfig,
      name: "Draft cap",
      description: null,
    });
    expect(test.navigateMock).toHaveBeenCalledWith("/policies/pol_corp_spend");
  });

  it("shows the service error and stays on the editor", async () => {
    const test = harness({
      error: new ApiError("Request validation failed", 400, "INVALID_PAYLOAD"),
    });

    const outcome = await runVersionAction(params(test, { mode: "draft" }));

    expect(outcome).toEqual({ kind: "failed", error: "Request validation failed" });
    expect(test.navigateMock).not.toHaveBeenCalled();
  });
});
