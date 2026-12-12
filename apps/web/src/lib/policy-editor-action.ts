/**
 * The two save actions of the fixed-form version editor (`save-and-activate-version`).
 *
 * `PolicyEditor` has two explicit actions, and this module owns everything behind
 * them so the behavior is unit-testable in the web workspace's node environment
 * (no DOM):
 *
 * - **the endpoint**: `POST /api/policies/:id/versions` (Save as new draft) and
 *   `POST /api/policies/:id/versions/activate` (Save and Activate) take the same
 *   `{ config, name, description }` body — the current version-create contract;
 * - **the payload**: the same browser-side metadata rules the editor renders
 *   (`@/lib/version-metadata`), with the empty description sent as `null`, which
 *   the service accepts and stores as `null`;
 * - **the confirmation**: Save and Activate asks before anything is written
 *   because it changes the live policy; Save as new draft does not;
 * - **the redirect**: Save and Activate lands on the new active version's page
 *   (`/policies/:id/v/:version`), while Save as new draft keeps its existing
 *   redirect to the policy detail (`/policies/:id`);
 * - **the failure**: a service error is surfaced as its envelope message, a
 *   transport failure as a generic message, and a failed action never navigates —
 *   no draft is silently created.
 *
 * Nothing here imports React or touches `window`; the component injects
 * `window.confirm`, `postJson`, and the router.
 */

import type { PolicyConfig } from "@spendlab/domain/policy";
import { ApiError } from "@/lib/client";
import { checkVersionDescription, checkVersionName } from "@/lib/version-metadata";

/** Which save action the operator chose. */
export type VersionSaveMode = "draft" | "activate";

/** The version-create body both endpoints accept. */
export interface VersionSavePayload {
  config: PolicyConfig;
  /** Trimmed version label, 1–80 characters. */
  name: string;
  /** Trimmed description, or `null` when the operator left it empty. */
  description: string | null;
}

/** The saved version, as much of it as the editor needs. */
export interface SavedVersion {
  id: string;
  version: number;
  status: string;
  name: string;
  description: string | null;
}

/** The success body of both version-create endpoints. */
export interface VersionSaveResponse {
  version: SavedVersion;
}

/** What a save attempt did; the component renders the invalid/failed cases. */
export type VersionSaveOutcome =
  | { kind: "saved"; version: SavedVersion }
  | { kind: "invalid"; field: "name" | "description"; error: string }
  | { kind: "cancelled" }
  | { kind: "failed"; error: string };

/** The confirmation Save and Activate requires; it changes the live policy. */
export const ACTIVATE_CONFIRMATION =
  "Save and activate this version? It creates a new version and makes it the live policy; the current active version will be archived.";

/** Idle button labels, in the order the editor shows them. */
export const VERSION_ACTION_LABELS: Record<VersionSaveMode, { idle: string; busy: string }> = {
  draft: { idle: "Save as new draft", busy: "Saving draft…" },
  activate: { idle: "Save and Activate", busy: "Activating…" },
};

/** The path suffix each mode posts to; the draft path is the plain version route. */
const VERSION_PATH_SUFFIX: Record<VersionSaveMode, string> = {
  draft: "",
  activate: "/activate",
};

/** The endpoint for one save action. */
export function versionActionPath(policyId: string, mode: VersionSaveMode): string {
  return `/api/policies/${encodeURIComponent(policyId)}/versions${VERSION_PATH_SUFFIX[mode]}`;
}

/**
 * Where the editor goes after a save.
 *
 * Save and Activate redirects to the new active version so the operator sees it;
 * Save as new draft keeps the existing redirect to the policy detail.
 */
export function versionActionRedirect(
  policyId: string,
  mode: VersionSaveMode,
  version: SavedVersion,
): string {
  return mode === "activate"
    ? `/policies/${policyId}/v/${version.version}`
    : `/policies/${policyId}`;
}

/** The confirmation message for a mode; `null` means no confirmation. */
export function versionActionConfirmation(mode: VersionSaveMode): string | null {
  return mode === "activate" ? ACTIVATE_CONFIRMATION : null;
}

/** The button label and disabled state for a mode while an action is pending. */
export function versionActionState(
  mode: VersionSaveMode,
  pending: VersionSaveMode | null,
): { label: string; disabled: boolean } {
  const labels = VERSION_ACTION_LABELS[mode];
  return {
    label: pending === mode ? labels.busy : labels.idle,
    // Both actions are disabled while either save is in flight: two creates in
    // parallel would race for the same next version number.
    disabled: pending !== null,
  };
}

/** The payload, or the first metadata problem the editor must show. */
export function buildVersionPayload(
  config: PolicyConfig,
  versionName: string,
  versionDescription: string,
): { ok: true; payload: VersionSavePayload } | { ok: false; field: "name" | "description"; error: string } {
  const name = checkVersionName(versionName);
  if (!name.ok) {
    return { ok: false, field: "name", error: name.error };
  }
  const description = checkVersionDescription(versionDescription);
  if (!description.ok) {
    return { ok: false, field: "description", error: description.error };
  }
  return {
    ok: true,
    payload: { config, name: name.name, description: description.description },
  };
}

/** The message the editor shows for a failed request. */
function saveErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  return "Could not reach the server.";
}

export interface RunVersionActionParams {
  policyId: string;
  mode: VersionSaveMode;
  config: PolicyConfig;
  /** Raw version-name input. */
  versionName: string;
  /** Raw version-description input. */
  versionDescription: string;
  /** Browser confirmation; `false` cancels before anything is posted. */
  confirm: (message: string) => boolean;
  /** The same-origin POST; `postJson` in the component, a fake in tests. */
  post: (path: string, payload: VersionSavePayload) => Promise<VersionSaveResponse>;
  /** Navigate after a successful save. */
  navigate: (path: string) => void;
}

/**
 * Validate, confirm (Save and Activate only), post, and navigate.
 *
 * Order matters: an invalid form posts nothing, a cancelled confirmation posts
 * nothing, and a failed request navigates nowhere — so "Save and Activate" can
 * never leave a draft behind or move the page without a saved version.
 */
export async function runVersionAction(
  params: RunVersionActionParams,
): Promise<VersionSaveOutcome> {
  const built = buildVersionPayload(params.config, params.versionName, params.versionDescription);
  if (!built.ok) {
    return { kind: "invalid", field: built.field, error: built.error };
  }

  const confirmation = versionActionConfirmation(params.mode);
  if (confirmation !== null && !params.confirm(confirmation)) {
    return { kind: "cancelled" };
  }

  let response: VersionSaveResponse;
  try {
    response = await params.post(versionActionPath(params.policyId, params.mode), built.payload);
  } catch (error) {
    return { kind: "failed", error: saveErrorMessage(error) };
  }

  const version = response?.version;
  if (version === undefined || version === null || typeof version.version !== "number") {
    return { kind: "failed", error: "The server did not return the saved version." };
  }

  params.navigate(versionActionRedirect(params.policyId, params.mode, version));
  return { kind: "saved", version };
}
