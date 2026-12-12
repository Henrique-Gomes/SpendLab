# Proposal

## Why

The optimizer only minimizes the review rate, treating bad approvals and denials as guardrails. Operators need to choose which outcome to optimize and set the other outcomes as limits. Bad approvals and deny rate are different harms and should not be forced into an arbitrary sum.

## What Changes

- Add one selectable target to `POST /api/optimize`: manual approvals (`review_rate`, default), bad approvals (`bad_approvals`), deny rate (`deny_rate`), or review cost (`review_cost`).
- For the bad-approval target and cap, the operator chooses the measure per run: rate (default) or amount. The result reports both.
- Add caps: maximum manual approvals relative to baseline (`maxReviewRateRelative`, default 0.05), maximum bad approvals relative to baseline on the selected measure (`maxBadApprovalRelative`, default 0.05), maximum deny-rate delta (`maxDenyRateDelta`, default 0.01), and maximum false-rejection delta (`maxFalseRejectionDelta`, default 0.01).
- Minimum target reduction: review mode keeps `minReviewReduction` (0.2); the other targets use `minObjectiveReduction` (0.1) on train and validation. `targetReviewReduction` remains a displayed target, not a feasibility condition.
- The search accepts a strict improvement in the selected target that passes every cap, using the same coordinate hill climb, step halving, determinism, and budgets. The score is normalized to the baseline target (baseline 100, lower is better); review mode keeps the existing review score.
- The optimizer screen exposes the target, the bad-approval measure, and the four caps; the default review-rate behavior is unchanged.
- **BREAKING** the result gains target/cap fields; the request fields are additive.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `policy-optimization`: the request accepts one target and caps, the search and guardrails become target-aware, feasibility and score follow the target, and the optimizer screen exposes the choice. The default review-rate contract is preserved.

## Impact

- `src/lib/optimizer/search.ts`: target accessors, fast bad-approval amount and review cost, acceptance, guard, feasibility, sort, score, and result.
- `src/app/api/optimize/route.ts`: target, measure, and cap validation.
- `src/components/optimizer-client.tsx`: target selector, measure toggle, cap inputs, and result labels.
- Tests for the unchanged default plus each target, both bad-approval measures, caps, infeasibility, and determinism; e2e coverage for one non-review target.
- The split/ClickHouse changes do not modify these requirements; the simopt port must preserve the target and caps.
