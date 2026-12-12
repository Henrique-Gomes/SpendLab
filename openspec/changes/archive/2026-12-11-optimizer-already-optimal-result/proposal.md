# Proposal

## Why

When the current policy is already optimal for the selected knobs and guardrails, the optimizer returns the baseline and the UI presents a "Best effort / Guardrails not met" card full of warnings and violations. The result is technically correct but reads as a failure; the operator should see a positive "already optimal" state and only reveal the diagnostics on demand.

## What Changes

- When the result returns the baseline (`BASELINE_RETURNED`) and proposes no changes (`flipped.total === 0`), the primary result SHALL be a green "Already optimal" state explaining that the current policy is already optimal for the selected knobs and guardrails, with a 100/100 score.
- Hide Accept-as-draft when there is nothing to accept. Put warnings, violations, and budget details under a collapsed "More details" control.
- A best-effort candidate that actually differs from the baseline stays a "Best effort" result with its guardrail details visible.
- No API, optimizer algorithm, or result-field change; the UI interprets the existing result.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `policy-optimization`: the optimizer UI presents an already-optimal baseline as a positive state with collapsed diagnostics.

## Impact

- `src/components/optimizer-client.tsx`: the result card condition, the green state, the collapsed details, and the Accept visibility.
- Tests/build and a rendered check for the already-optimal, changed-infeasible, and feasible cases.
- No database, API, or schema change.
