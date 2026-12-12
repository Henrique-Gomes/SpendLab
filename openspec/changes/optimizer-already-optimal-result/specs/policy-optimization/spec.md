# Spec Delta

## MODIFIED Requirements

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
