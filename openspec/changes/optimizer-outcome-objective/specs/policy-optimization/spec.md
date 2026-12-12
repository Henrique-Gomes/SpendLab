# Spec Delta

## MODIFIED Requirements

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

## ADDED Requirements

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
