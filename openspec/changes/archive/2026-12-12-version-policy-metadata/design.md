# Design

## Context

`Policy` stores the stable policy name and description; `PolicyVersion` stores the immutable config, config hash, status, optional note, and metrics. The fixed-form `PolicyEditor` edits only the config and posts a new version with a generated note. The policy detail page exposes the separate `RenamePolicy` control and `PATCH /api/policies/:id`. The policy list, detail, dashboard, simulator, and optimizer display `policy.name`/`description`. The `Policy` table supports multiple policies; each needs a stable name for identification.

## Goals / Non-Goals

**Goals:**

- Keep `Policy.name` stable as the policy/family identity.
- Make version name/description per-version metadata, edited with the config.
- Let drafts carry their own names/descriptions.
- Remove the policy-level rename endpoint and control.
- Show the stable policy name plus the active version metadata.
- Preserve config, config hash, evaluation, simulation, optimizer behavior, and the version lifecycle.

**Non-Goals:**

- No new policy-creation UI or policy-name editing flow; the stable name is set at creation/seed.
- No version-update endpoint, name uniqueness, auth, or approval flow.
- No generic condition/rule builder, config-schema change, or config-hash change.
- No stable **description** on `Policy`; descriptions are versioned.

## Decisions

### Stable policy name, versioned version metadata

`Policy.name` remains the required stable policy identifier. `PolicyVersion` gains `name` (required, trimmed 1–80) and `description` (optional, max 500); `PolicyVersion.note` is folded into `description`; `Policy.description` is removed. The policy list/detail/dashboard show the stable policy name plus the active version's name/description. Activation changes the active version label/description, never the policy name. The policy id remains the stable route/reference key.

Alternatives: move the policy name entirely to the version (the active version would change the policy's identity; the user rejected this after checking the multi-policy table); keep both Policy.name and Policy.description plus version metadata (two overlapping descriptions); store version metadata in the config JSON (it would enter the config hash and the fixed schema).

### The editor owns version metadata

The fixed-form editor gains a "Version details" section with the version name and description above limits/rules; the stable policy name is shown read-only in the context. Saving creates a new version with the config and version metadata. The version page passes the current version's metadata as initial values. The editor validates both fields and surfaces service errors. The detail page loses `RenamePolicy`; the `PATCH` route, `updatePolicyName` service/store method, and `patchJson` usage are removed. The existing policy-name validation helper is reused for the version name.

Alternatives: a modal on the policy detail (does not name the draft or keep metadata with the config); a separate metadata page (fragments the fixed form); editing the stable policy name in the same form (turns a version save into a policy rename and violates the stable identity).

### API, seed, and optimizer accept

`POST /api/policies/:id/versions` accepts `{ config, name, description? }`; `note` is removed. The policy service keeps the stable policy name and includes the version metadata on each version; list/detail responses expose both. The seed baseline sets the stable name `Corporate spend policy` and the baseline version name/description (for example `Baseline` / `Baseline policy for corporate spend.`). The optimizer accept supplies an explicit default version name/description (for example `Optimizer candidate` / `Accepted optimizer candidate`), creates one draft, and redirects to it as today.

Alternatives: make the version name optional and default silently (hides the naming step); let the optimizer create an unnamed draft (recreates the original problem); rename the policy from the accept flow (unnecessary and dangerous).

### Migration

The control migration adds `PolicyVersion.name` and `description`, keeps `Policy.name`, and removes `Policy.description` and `PolicyVersion.note`. It backfills each version's version name from the old note when present (otherwise a deterministic `Version N` label) and the version description from the old policy description or note. It then sets version `name` NOT NULL and drops the removed columns. The generated control client is refreshed. The stable policy name is never changed by the migration. No config re-evaluation or metric rewrite is needed; the config hash and metrics stay untouched. The seed/reset reproduce the baseline metadata.

## Risks / Trade-offs

- **Stable policy name vs draft labels** → the policy name stays fixed; the version name/description carry draft intent. The list/detail/dashboard show both.
- **Existing rename behavior is removed** → the archived `edit-policy-name` requirement is removed; the stable name is set at creation/seed; users set version metadata in the editor. Tests/e2e that rename must be replaced with version-creation/activation checks.
- **Migration mapping** → the old note and policy description can both exist; the backfill prioritizes the per-version note for the version name, and the policy description/note for the description. The seed sets a known baseline label and description.
- **Multiple policies** → each policy keeps its stable name; the version selectors show policy name plus version label. The dashboard still reads the primary/first policy, as today.
- **Version name uniqueness** → not enforced; the version number remains the unique key.
- **Optimizer default** → the accepted draft still needs an explicit version name; the client supplies one and the editor can create a renamed version.

## Migration Plan

1. Add the control schema columns/migration; backfill; drop `note` and `Policy.description`; regenerate the control client.
2. Update the policy service/API and seed; remove the PATCH/rename path.
3. Update the web editor, version page, policy detail/list/dashboard/compare, and optimizer accept; remove `RenamePolicy`/`patchJson` usage.
4. Update tests and the e2e to name a version, verify history/display, activate, and reset while asserting the policy name is unchanged.
5. Update docs, run lint/typecheck/tests/build, and verify the seeded baseline; no config/evaluator changes.
