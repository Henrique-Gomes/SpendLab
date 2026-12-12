/**
 * The version-name and version-description rules, mirrored from the service.
 *
 * `POST /api/policies/:id/versions` validates `{ name, description? }` with
 * `versionNameSchema` / `versionDescriptionSchema` in
 * `apps/simopt/src/policies/service.ts`: the version name is trimmed and must be
 * 1–80 characters, the optional description is trimmed and must be at most 500
 * characters (an empty one is stored as `null`). This module is the browser-side
 * copy of those rules, so the fixed-form editor can reject invalid metadata
 * before the round trip; the service remains the authority and answers
 * `400 INVALID_PAYLOAD` for anything these checks would have caught.
 *
 * The stable policy name is not validated here: it is policy identity, set at
 * creation/seed, and not editable in the UI.
 *
 * Kept free of React so it is unit-testable in the node environment the web
 * workspace runs under (no DOM).
 */

/** Longest accepted version name, in characters after trimming. */
export const VERSION_NAME_MAX_LENGTH = 80;

/** Longest accepted version description, in characters after trimming. */
export const VERSION_DESCRIPTION_MAX_LENGTH = 500;

/** The validated version name, or the message to show for the raw input. */
export type VersionNameCheck =
  | { ok: true; name: string }
  | { ok: false; error: string };

/** The validated version description, or the message to show for the raw input. */
export type VersionDescriptionCheck =
  | { ok: true; description: string | null }
  | { ok: false; error: string };

/**
 * Trim and validate a version name.
 *
 * The error messages are the ones the editor renders: they name the rule, not
 * the request, so an operator can fix the input without reading the API docs.
 */
export function checkVersionName(value: string): VersionNameCheck {
  const name = value.trim();
  if (name.length === 0) {
    return { ok: false, error: "Enter a version name." };
  }
  if (name.length > VERSION_NAME_MAX_LENGTH) {
    return {
      ok: false,
      error: `Use ${VERSION_NAME_MAX_LENGTH} characters or fewer (${name.length} so far).`,
    };
  }
  return { ok: true, name };
}

/** Trim and validate the optional version description; empty becomes `null`. */
export function checkVersionDescription(value: string): VersionDescriptionCheck {
  const description = value.trim();
  if (description.length > VERSION_DESCRIPTION_MAX_LENGTH) {
    return {
      ok: false,
      error: `Use ${VERSION_DESCRIPTION_MAX_LENGTH} characters or fewer (${description.length} so far).`,
    };
  }
  return { ok: true, description: description.length === 0 ? null : description };
}
