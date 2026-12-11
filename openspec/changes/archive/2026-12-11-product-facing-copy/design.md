# Design

## Context

See `proposal.md` — Why. The affected strings are all user-visible literals in the app shell, dashboard, reset action, policy editor, policies pages, and the seeded policy description. The seeded description is stored in Postgres and refreshed on reset/reseed; it is not part of the dataset fingerprint. The project's living docs, OpenSpec history, and research are intentionally out of scope.

## Goals / Non-Goals

**Goals:**

- Replace the demo and non-goal copy with concise, capability-oriented language.
- Make the curated transactions section explain why those transactions are worth inspecting.
- Keep the change copy-only: no behavior, API, schema, or metric changes.
- Leave a repeatable source audit so the framing does not creep back in.

**Non-Goals:**

- No rewrite of README, `docs/`, OpenSpec research, or archived changes.
- No redesign of the dashboard, footer layout, or policy editor.
- No claim that the product has authentication, payments, or other missing capabilities.
- No change to seeded data beyond the policy description text.

## Decisions

### A new `product-presentation` capability

The copy spans the global shell, dashboard, policy list, editor, reset action, and seeded policy description. A cross-cutting capability keeps the rule in one place instead of scattering it across `dashboard` and `policy-management`.

Alternatives: adding requirements to `dashboard` (misses the footer, reset, editor, and seeded description); adding one requirement to each affected capability (fragmented and easy to miss).

### Exact copy choices

| Location | Current | New |
| --- | --- | --- |
| Dashboard transaction-section eyebrow | "Story rows" | "Policy cases" |
| Dashboard transaction-section heading | "Designed for a demo" | "Transactions" |
| App-shell footer | "SpendLab · deterministic replay, no auth, no production payments." | "SpendLab · deterministic replay · explainable decisions · versioned policies." |
| Reset action | "rebuilds the deterministic demo" | "rebuilds the deterministic dataset" |
| Policy editor | "Category blocks are fixed for the demo and are not optimizer knobs." | "Category blocks are fixed by the policy schema and are not optimizer knobs." |
| Policies page | "Seed the demo dataset to create the baseline corporate spend policy." | "Seed the dataset to create the baseline corporate spend policy." |
| Version editor | "This fixed set of knobs is the demo's policy editor. Saving creates…" | "This fixed set of knobs is the policy editor. Saving creates…" |
| Seeded policy description | "Baseline policy for the SpendLab demo." | "Baseline policy for corporate spend." |

The exact prose may be refined during implementation as long as it meets the spec: capability-oriented, no demo framing, no non-goal list.

Alternatives: naming the product "sandbox" everywhere (still accurate, but the user asked to remove demo/non-goal framing, not to rename the sandbox concept); claiming production readiness (false).

### Footer communicates strengths

The left footer span lists capabilities; the existing right span "stateless simulator + optimizer" is already a strength and stays. Removed: "no auth", "no production payments". Added: explainable decisions and versioned policies, which are the product's differentiators.

Alternatives: a single tagline ("Deterministic policy workbench"); keeping the removed non-goals as a "scope" link (the user asked to remove them from the UI).

### Seeded description is refreshed by reset

`Policy.description` is stored data. The seed writes the new text on the next `db:seed`/reset; no migration is needed. The dataset fingerprint covers seed identity, feature rows, and amounts, not the policy description, so it is unchanged.

Alternatives: a data migration that updates the existing row (unnecessary for a demo reset path); leaving the old description (would fail the copy audit after a reset and confuse the UI).

### Audit is a source-level guard

The verification scans user-visible strings under `src/` for `demo`, `no auth`, `production payments`, and `non-goal`, case-insensitively. The new spec itself and historical docs may still contain the words because they are not user-facing; the audit is scoped to `src/`.

Alternatives: a runtime DOM test (the repo has no browser harness); a lint rule over JSX text (more setup than the copy change warrants).

## Risks / Trade-offs

- **Copy is subjective** → the spec fixes the intent, not the prose; implementation can refine wording without a spec change.
- **The seeded description is stale until reset** → call this out in the change tasks and verification; a normal reset refreshes it.
- **Source audit false positives** → if a future internal identifier uses "demo", the audit flags it; rename the identifier or narrow the audit to rendered text. The current code has no such identifier.
- **Footer space** → the strengths line is longer than the removed non-goal line; the footer already wraps on small screens, and the right span remains separate.
- **No UI test harness** → verify with `npm run verify`, the source audit, and a rendered smoke check rather than component tests.

## Migration Plan

1. Replace the seven copy locations and update the seeded policy description.
2. Run the source audit and `npm run verify`.
3. Reset the sandbox and confirm the new policy description appears through the API/UI; confirm the fingerprint is unchanged.
4. Archive the change after review.

Rollback: revert the copy commit; the seeded description returns on the next reset.
