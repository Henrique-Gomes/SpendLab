/**
 * The policy-name rule, mirrored from the service.
 *
 * `PATCH /api/policies/:id` validates `{ name }` with
 * `policyNameSchema` in `apps/simopt/src/policies/service.ts`: the value is
 * trimmed and must then be 1–80 characters. This module is the browser-side
 * copy of that rule, so the inline rename control can reject an invalid name
 * before the round trip; the service remains the authority and answers
 * `400 INVALID_PAYLOAD` for anything this check would have caught.
 *
 * Kept free of React so it is unit-testable in the node environment the web
 * workspace runs under (no DOM).
 */

/** Longest accepted policy name, in characters after trimming. */
export const POLICY_NAME_MAX_LENGTH = 80;

/** Longest accepted policy name in UTF-16 code units; `maxLength` for inputs. */
export const POLICY_NAME_MIN_LENGTH = 1;

/** The validated name, or the message to show for the raw input. */
export type PolicyNameCheck =
  | { ok: true; name: string }
  | { ok: false; error: string };

/**
 * Trim and validate a policy name.
 *
 * The error messages are the ones the control renders: they name the rule, not
 * the request, so an operator can fix the input without reading the API docs.
 */
export function checkPolicyName(value: string): PolicyNameCheck {
  const name = value.trim();
  if (name.length < POLICY_NAME_MIN_LENGTH) {
    return { ok: false, error: "Enter a policy name." };
  }
  if (name.length > POLICY_NAME_MAX_LENGTH) {
    return {
      ok: false,
      error: `Use ${POLICY_NAME_MAX_LENGTH} characters or fewer (${name.length} so far).`,
    };
  }
  return { ok: true, name };
}
