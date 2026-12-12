# policy-optimization Specification

## Purpose

Searches selected policy knobs under explicit guardrails and returns a deterministic candidate with train and validation metrics, diffs, flips, and feasibility.

## Requirements

### Requirement: Optimization is synchronous

`POST /api/optimize` SHALL perform the search in the request and return the complete result with status 200. The response SHALL NOT contain a run id, job status, progress, or cancellation handle, and the system SHALL NOT require polling.

#### Scenario: Client receives the candidate directly

- **WHEN** a client posts a valid optimization request
- **THEN** the response is 200 and contains the candidate, metrics, diffs, and flips

#### Scenario: No job lifecycle exists

- **WHEN** a client inspects the optimization response
- **THEN** there is no run id, status URL, progress field, or cancel endpoint

### Requirement: Optimization accepts explicit thresholds

The optimizer SHALL accept a required baseline version id, a target, a bad-approval measure, selected knob ids, target and minimum reductions, the review, bad-approval, false-rejection, and deny caps, a seed, and evaluation/time budgets. Defaults SHALL be `review_rate`, `rate`, 0.3, 0.2, 0.1, 0.05, 0.05, 0.01, 0.01, 1337, 300, and 20000 respectively.

#### Scenario: Defaults are applied

- **WHEN** a client posts only a baseline version id
- **THEN** the result records the default target, measure, thresholds, seed, and budgets

#### Scenario: Client overrides thresholds

- **WHEN** a client supplies a different target minimum or cap
- **THEN** that value is used in the selected target's feasibility and echoed in the result

#### Scenario: Target defaults to manual approvals

- **WHEN** a request omits the target
- **THEN** the optimizer uses `review_rate`

#### Scenario: Bad-approval measure defaults to rate

- **WHEN** a request omits the bad-approval measure
- **THEN** the optimizer uses `rate`

#### Scenario: Caps are explicit

- **WHEN** an operator sets the review, bad-approval, false-rejection, or deny caps
- **THEN** the result echoes each value used

### Requirement: Optimization request values are bounded

Target and minimum review reduction SHALL be between 0 and 0.9. Maximum bad-approval relative increase SHALL be between 0 and 1. False-rejection and deny-rate deltas SHALL be between 0 and 0.1. Maximum evaluations SHALL be 10–600, and maximum wall-clock milliseconds SHALL be 1,000–30,000. A request outside these bounds SHALL return 400.

#### Scenario: Out-of-range budget is rejected

- **WHEN** a client requests more than 600 evaluations
- **THEN** the system returns 400

#### Scenario: Boundary is accepted

- **WHEN** a client requests exactly 600 evaluations
- **THEN** the system accepts the request

### Requirement: Search space is limited to 17 knobs

The optimizer SHALL expose exactly 17 knobs: five monetary limits and twelve rule or toggle knobs. The default selection SHALL be after-hours review, weekend review, and new-merchant review. Every candidate value SHALL stay within the knob's bounds and on its step grid, and the search SHALL NOT add, remove, or rename policy fields.

#### Scenario: Default selection is three knobs

- **WHEN** a client does not supply knob ids
- **THEN** the result records after-hours, weekend, and new-merchant as the selected knobs

#### Scenario: Structural edits are impossible

- **WHEN** the optimizer proposes a candidate
- **THEN** every policy field outside the selected knobs is unchanged

### Requirement: Search uses train and validation splits

The system SHALL split rows at `2025-07-01T00:00:00Z`: train rows occur before that instant and validation rows occur at or after it. The search SHALL use train rows only, and validation SHALL be evaluated only for the final candidates.

#### Scenario: Validation does not guide the search

- **WHEN** the optimizer evaluates neighbors
- **THEN** those evaluations use train rows only

#### Scenario: Final candidate has validation metrics

- **WHEN** the search finishes
- **THEN** the result reports train, validation, and full-dataset metrics for the baseline and candidate

### Requirement: Guardrails constrain the candidate

The candidate SHALL satisfy the manual-approval cap (review rate at most baseline times one plus the relative cap), the bad-approval cap (the selected rate or amount at most baseline times one plus the relative cap), the false-rejection cap (baseline plus delta), and the deny-rate cap (baseline plus delta). A candidate violating any cap SHALL be reported as infeasible.

#### Scenario: Bad-approval guardrail blocks a candidate

- **WHEN** a candidate raises the selected bad-approval measure beyond the allowed relative increase
- **THEN** the candidate is infeasible and the violation is reported

#### Scenario: Validation violation is reported

- **WHEN** a candidate passes on train but fails an applicable cap on validation
- **THEN** the result is infeasible and names the validation violation

#### Scenario: Manual-approval cap blocks a candidate

- **WHEN** a non-review target raises the review rate beyond the relative cap
- **THEN** the candidate is infeasible and the review-rate violation is reported

#### Scenario: Bad-approval cap uses the selected measure

- **WHEN** the operator selects the amount measure
- **THEN** the bad-approval cap is checked against the bad-approval amount, not the rate

#### Scenario: Deny cap blocks a candidate

- **WHEN** a candidate raises the deny rate beyond the allowed delta
- **THEN** the candidate is infeasible and the deny-rate violation is reported

### Requirement: Search is a deterministic coordinate hill climb

The search SHALL start from the baseline, try each selected knob's toggle or plus/minus step neighbor, accept only a cap-passing strict improvement in the selected target, halve numeric steps when no neighbor improves, and stop when the budget is exhausted or no numeric step remains. It SHALL use no random numbers.

#### Scenario: Improvement is accepted only when it beats the current candidate

- **WHEN** a neighbor improves the selected target and passes the caps
- **THEN** it becomes the new current candidate and a history entry is recorded

#### Scenario: Step halving occurs when no neighbor improves

- **WHEN** no neighbor improves the selected target
- **THEN** numeric steps are halved and the search continues until the minimum step or budget

#### Scenario: Non-review target accepts improvements

- **WHEN** the target is bad approvals, deny rate, or review cost and a neighbor lowers that target within the caps
- **THEN** it is accepted even if the review rate increases within the manual-approval cap

### Requirement: Result reports the full optimization contract

The response SHALL include baseline/candidate configs with train/validation/full metrics; hash; score; feasibility/reductions/deltas; diffs; flips; history; warnings; budget; knobs; thresholds; seed; algorithm version; and dataset metadata with transaction/outcome watermarks and lags. The baseline score SHALL be 100; the candidate review score SHALL be candidate/baseline full-dataset review rate × 100.

#### Scenario: Result can be replayed

- **WHEN** a client inspects a successful result
- **THEN** it can identify the baseline, candidate config, dataset, transaction/outcome watermarks, seed, algorithm version, and budget

#### Scenario: Candidate score is normalized to the baseline

- **WHEN** the candidate has 20.4 percent review and the baseline has 57.9 percent
- **THEN** the candidate score is approximately 35.2

#### Scenario: Stale analytics is visible

- **WHEN** transaction or outcome ingestion lags during an optimization
- **THEN** the result reports both watermarks/lags used for the search

### Requirement: Feasibility is reported explicitly

The result SHALL set `feasible` to true only when the selected target meets its minimum reduction on train and validation and every cap holds on both splits. It SHALL list every violation. When no candidate is feasible, the optimizer SHALL return a best-effort candidate with `feasible` false and the `NO_FEASIBLE_CANDIDATE` warning.

#### Scenario: Feasible candidate

- **WHEN** a candidate meets every applicable constraint on both splits
- **THEN** `feasible` is true and no violations are listed

#### Scenario: Infeasible run still returns a candidate

- **WHEN** no candidate meets every applicable constraint
- **THEN** the response contains the best-effort candidate and `NO_FEASIBLE_CANDIDATE`

#### Scenario: Non-review target feasibility

- **WHEN** the target is not manual approvals
- **THEN** feasibility uses `minObjectiveReduction` instead of the review minimum

### Requirement: Diffs and flips describe the change

The result SHALL include policy diffs with path, before, after, direction, and label, plus flips with total and destination counts and a sample of at most 50 flips. Each flip SHALL include transaction identity, amount, employee and merchant names, category, from-action, to-action, and reason.

#### Scenario: Default run shows three diffs

- **WHEN** the default three-knob run produces the documented candidate
- **THEN** the result contains three policy diffs

#### Scenario: Flip sample is capped

- **WHEN** more than 50 actions change
- **THEN** the sample contains 50 flips and the totals contain the full counts

### Requirement: Warnings and budget are reported

The result SHALL report evaluations used, elapsed milliseconds, both budget limits, and whether the budget was exhausted. It SHALL include applicable warnings from `NO_FEASIBLE_CANDIDATE`, `BUDGET_EXHAUSTED`, `INSUFFICIENT_REVIEW_REDUCTION`, `NO_FLIPS`, and `BASELINE_RETURNED`.

#### Scenario: Budget exhaustion is visible

- **WHEN** the search stops because it reached a budget limit
- **THEN** `exhausted` is true and `BUDGET_EXHAUSTED` is present

#### Scenario: Unchanged baseline is visible

- **WHEN** the best candidate equals the baseline
- **THEN** `BASELINE_RETURNED` is present

### Requirement: Target and minimum reduction have distinct roles

The result SHALL echo `targetReviewReduction` for reporting. The enforced feasibility threshold SHALL be `minReviewReduction`; the target value SHALL NOT change the search or feasibility result in the current build.

#### Scenario: Target is recorded

- **WHEN** a client supplies a target review reduction
- **THEN** the result echoes that value

#### Scenario: Minimum controls feasibility

- **WHEN** the candidate reaches the minimum but not the target
- **THEN** the candidate can still be feasible

### Requirement: Accepting creates one draft

Accepting SHALL post the candidate config, a version name (1–80), and an optional description, creating exactly one draft version with that metadata. Defaults SHALL be explicit; the editor SHALL allow a new version with different metadata. The stable policy name SHALL remain unchanged. Accepting SHALL NOT activate, create a second version, or call a separate accept endpoint.

#### Scenario: Accept creates a draft

- **WHEN** the operator accepts a feasible candidate
- **THEN** one new draft version is created from the candidate configuration with a version name and description

#### Scenario: Accept does not activate

- **WHEN** the draft is created
- **THEN** the active version and the baseline version remain unchanged

#### Scenario: Draft metadata is editable

- **WHEN** the operator opens the created draft
- **THEN** its version name and description are visible and the editor can save a new version with different metadata

### Requirement: Optimization errors are explicit

The optimizer SHALL return 404 for an unknown baseline version, 422 when the dataset is not seeded, has insufficient rows, or has an insufficient matured labeled population, 400 when no valid knob is selected, and 500 for an unexpected failure.

#### Scenario: Unknown baseline is rejected

- **WHEN** a client posts a baseline version id that does not exist
- **THEN** the system returns 404

#### Scenario: No knobs is rejected

- **WHEN** a client selects only unknown knob ids
- **THEN** the system returns 400

#### Scenario: Insufficient labels are rejected

- **WHEN** the matured labeled population is below the minimum
- **THEN** the system returns 422 with `INSUFFICIENT_LABELED_DATA`

### Requirement: Optimizer uses matured labels

The optimizer SHALL derive labels from the ClickHouse `transaction_outcomes` replica and restrict search and validation to rows whose label has matured at `labelAsOf`. Unknown rows SHALL be excluded from guardrails and scoring. When the matured labeled population is insufficient, it SHALL return 422 with `INSUFFICIENT_LABELED_DATA`.

#### Scenario: Immature rows are excluded

- **WHEN** the label date leaves some rows unknown
- **THEN** the optimizer evaluates only matured rows

#### Scenario: Default date matches the fixture

- **WHEN** a request omits the label date
- **THEN** the optimizer uses 2026-02-28

#### Scenario: Insufficient labels are rejected

- **WHEN** fewer matured labeled rows exist than the minimum
- **THEN** the optimizer returns 422

#### Scenario: Label metadata is returned

- **WHEN** an optimization completes
- **THEN** the result reports `labelAsOf`, labeled rows, unknown rows, coverage, and the outcome watermark/lag used

### Requirement: Optimizer reports label metadata

The result and dataset metadata SHALL report `labelAsOf`, labeled rows, unknown rows, coverage, the outcome watermark, and the outcome lag. These values SHALL identify the label population and outcome replica state used for the search.

#### Scenario: Result reports label state

- **WHEN** an optimization completes
- **THEN** the result includes `labelAsOf`, labeled rows, unknown rows, coverage, and outcome state

#### Scenario: Changing the date changes the population

- **WHEN** the same request uses an earlier label date
- **THEN** fewer rows are labeled and the reported coverage is lower

### Requirement: Optimizer UI exposes the contract

The optimizer screen SHALL let the operator select knobs and thresholds, run the search, view train and validation metrics, inspect the policy diff and flips, and accept the candidate as a draft. When the result is the unchanged baseline, the screen SHALL present an already-optimal state with the technical warnings and violations collapsed; when a best-effort candidate differs from the baseline, it SHALL present the best-effort state with the guardrail details.

#### Scenario: Operator runs and accepts

- **WHEN** the operator runs the optimizer and accepts a feasible candidate
- **THEN** the screen shows the new draft version and keeps the baseline visible

#### Scenario: Operator sees an infeasible result

- **WHEN** the run is infeasible and the candidate differs from the baseline
- **THEN** the screen shows the warnings and the best-effort candidate without offering a silent activation

#### Scenario: Already-optimal result is positive

- **WHEN** the optimizer returns the unchanged baseline with no flips
- **THEN** the primary result is green and says the policy is already optimal, and warnings/violations are available under a collapsed details control

#### Scenario: No draft is offered for an unchanged baseline

- **WHEN** the baseline is returned with no changes
- **THEN** the Accept-as-draft action is not offered

### Requirement: Optimization is deterministic under a fixed evaluation budget

For the same baseline, analytics rows, selected knobs, thresholds, and evaluation budget, the optimizer SHALL return the same candidate, diffs, flips, and history. The wall-clock budget MAY truncate the search, so identical results are guaranteed only when the evaluation budget is the binding limit.

#### Scenario: Repeat run is identical

- **WHEN** the same request is sent twice with the same evaluation budget against unchanged analytics rows
- **THEN** the candidate and history are identical

#### Scenario: Wall-clock truncation can vary

- **WHEN** the wall-clock budget is the binding limit
- **THEN** the result may differ because the search stopped at a different evaluation

#### Scenario: Changed analytics state is a different input

- **WHEN** ingestion has advanced between two optimizer runs
- **THEN** the results may differ and each response identifies its own watermark

### Requirement: Optimizer accept opens the created draft

After accepting a candidate, the optimizer screen SHALL navigate to the created draft version page at `/policies/:id/v/:version`. If the draft cannot be created, the screen SHALL stay on the optimizer and show the error. The created draft SHALL remain listed in the policy version history.

#### Scenario: Accept opens the draft

- **WHEN** an operator accepts a candidate and the version is created
- **THEN** the screen navigates to that draft's version page

#### Scenario: Failure does not navigate

- **WHEN** the draft creation fails
- **THEN** the optimizer stays open and displays the error

#### Scenario: Draft remains in history

- **WHEN** the operator returns to the policy page
- **THEN** the created draft is listed with its version and status

### Requirement: Optimization target is selectable

The optimize request SHALL accept one target: manual approvals (`review_rate`, default), bad approvals (`bad_approvals`), deny rate (`deny_rate`), or review cost (`review_cost`). The operator SHALL choose the bad-approval measure `rate` (default) or `amount`. The optimizer screen SHALL expose the target, measure, and caps.

#### Scenario: Manual approvals are the default target

- **WHEN** a request omits the target
- **THEN** the optimizer minimizes the review rate

#### Scenario: Bad approvals use the selected measure

- **WHEN** the target is bad approvals and the measure is rate or amount
- **THEN** the search minimizes that measure and the cap uses the same measure

#### Scenario: Deny rate is a target

- **WHEN** the target is deny rate
- **THEN** the search minimizes the deny rate while the review, bad-approval, and false-rejection caps apply

#### Scenario: Review cost is a target

- **WHEN** the target is review cost
- **THEN** the search minimizes the review cost while the review, bad-approval, false-rejection, and deny caps apply

#### Scenario: Operator selects target and caps

- **WHEN** an operator uses the optimizer screen
- **THEN** the target selector, bad-approval measure toggle, and cap inputs are available

### Requirement: Target results and score are explicit

The result SHALL echo the target, bad-approval measure, cap values, per-split target metrics and reductions, every violation, and a score normalized to the baseline target. Review mode SHALL keep the existing review score.

#### Scenario: Non-review result reports the target

- **WHEN** a client runs a non-review target
- **THEN** the result includes the target, measure, per-split target metrics and reductions, caps, and the target-normalized score

#### Scenario: Review result is unchanged

- **WHEN** a client runs the default review target
- **THEN** the existing review-rate result and score semantics are preserved
