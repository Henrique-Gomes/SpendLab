# Design

## Context

See `proposal.md` — Why. The optimizer client currently renders one card: feasible results are emerald; everything else is amber and labelled "Best effort / Guardrails not met", with warnings and violations printed inline and Accept disabled unless feasible. The result already carries `warnings`, `feasibility`, `flipped.total`, `policyDiffs`, and the baseline/candidate hashes.

## Goals / Non-Goals

**Goals:**

- Make the unchanged-baseline case read as success.
- Keep the technical diagnostics one click away.
- Preserve the best-effort presentation for actual changed candidates.

**Non-Goals:**

- No API, algorithm, warning, or feasibility change.
- No change to the feasible result or the accept flow.

## Decisions

### Detect the already-optimal case from the result

Treat `warnings.includes("BASELINE_RETURNED")` with `flipped.total === 0` as already optimal. The card uses the emerald treatment, the heading "Already optimal", an explanatory line, and the 100/100 score. Warnings, violations, and budget details move into a `<details>` block labelled "More details". The Accept button is omitted.

Alternatives: treating every invalid result as success (misleading when a changed candidate fails guardrails); adding an API flag (the existing result already contains the evidence).

### Keep best-effort for changed infeasible candidates

If the candidate differs from the baseline (`flipped.total > 0` or `policyDiffs.length > 0`) but is infeasible, keep the amber "Best effort" card and show the guardrail details; Accept remains disabled.

Alternatives: always show success when infeasible (hides a real failed search); always show failure when the baseline is returned (the current unfriendly behavior).

## Risks / Trade-offs

- **Ambiguous result** → the condition is explicit: baseline returned and no flips. A candidate that equals the baseline config but whose flips array is empty is already optimal; a changed candidate is not.
- **Hidden diagnostics** → the details control is keyboard-accessible and closed by default; the card still states that guardrails were not met if that is the reason.
- **Copy drift** → the UI text is product-facing and does not imply a new policy was found.

## Migration Plan

1. Add the result-state classification and the green already-optimal card with collapsed details.
2. Hide Accept for the unchanged baseline; keep the feasible and changed-infeasible paths.
3. Verify the three rendered states; run `npm run verify`.
4. No API or schema change.
