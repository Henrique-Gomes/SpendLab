# Design

## Context

See `proposal.md` — Why. The current `runOptimizer` minimizes train review rate with fixed guardrails and a review-normalized score. `measureFast` computes allow/review/deny, bad approvals, and false rejections, but not the bad-approval amount or review cost; the full `computeMetrics` already exposes both, so the fast path needs two extra accumulators. The split/ClickHouse changes leave this search contract alone.

## Goals / Non-Goals

**Goals:**

- Let the operator choose one target and set the other outcomes as caps.
- Add bad-approval rate/amount, deny rate, and review cost targets without changing the default review behavior.
- Keep acceptance, feasibility, score, determinism, and budgets explainable.

**Non-Goals:**

- No weighted or Pareto multi-objective search; one target per run.
- No new caps beyond manual approvals, bad approvals, false rejections, and deny rate. Risk catch, coverage, validation gap, and change count are future options.
- No changes to the 17 knobs, train/validation split, step halving, or budgets.

## Decisions

### Target enum and metric accessors

Add `target: "review_rate" | "bad_approvals" | "deny_rate" | "review_cost"` (default `review_rate`) and `badApprovalMeasure: "rate" | "amount"` (default `rate`). Extend `FastMetrics` with `badApprovalAmountCents` and `reviewCostCents`; cost = `review × 1200 + deny × 200`, using the existing $12/$2 assumptions. A single `targetValue(metrics, input)` reads the selected metric for acceptance, guard sorting, feasibility, and score.

Alternatives: keep the `risk` sum (arbitrary weights); build a separate search per target (duplication); use the full metrics in the loop (slower).

### One target, four caps, two minimums

The guard checks the manual-approval relative cap, the bad-approval relative cap on the selected measure, the false-rejection delta, and the deny-rate delta. The search accepts a neighbor only when the target value strictly decreases and the guard passes. Feasibility uses `minReviewReduction` (default 0.2) for review mode and `minObjectiveReduction` (default 0.1) for the other targets. `targetReviewReduction` remains a displayed target only.

Alternatives: use `minObjectiveReduction` for every mode (would change the default review result/feasibility); treat the manual cap as the objective (loses the other targets).

### Target-normalized score and result

The score is `100 × candidateTarget / baselineTarget` (baseline 100, lower better); review mode keeps the existing review score. If the baseline target is zero, the score is 100 when the candidate is zero and 0 otherwise. The result echoes target, measure, caps, per-split target metrics/reductions, all metrics, violations, and score. Candidate sorting and the final top list use the target value.

Alternatives: reuse the review score for every target (misleading); report raw counts (not comparable across splits).

### UI exposes the target, measure, and caps

The optimizer screen adds a target selector (Manual approvals, Bad approvals, Denials, Review cost), a rate/amount toggle for bad approvals, and inputs for the four caps. The default screen remains review-first. The request schema bounds the relative caps (0–1) and the deltas (0–1).

Alternatives: separate pages per target (duplication); hidden query flags (undiscoverable).

## Risks / Trade-offs

- **Default compatibility** → the default target and the existing minimum/guardrails are preserved; the new manual cap is satisfied by a review reduction. The documented default run should keep its numbers.
- **Amount/cost interpretation** → the UI labels the selected measure; the review-cost assumptions are stated.
- **Zero baselines** → the score has an explicit zero-baseline rule; tests cover it.
- **Relative caps** → all caps are relative to train/validation baselines, so the result must show both splits.
- **Determinism** → no random numbers; the wall-clock budget caveat is unchanged.

## Migration Plan

1. Extend the input/result types and `FastMetrics` (bad-approval amount, review cost); keep the default path.
2. Make acceptance, guard, feasibility, sorting, and score target-aware; test the unchanged default and each target.
3. Add the UI target/measure/cap controls and labels.
4. Extend e2e with one non-review target; update docs; run `npm run verify`.
5. No database or API path change beyond the request/response fields.
