# Spec Delta

## RENAMED Requirements

- FROM: `### Requirement: Evaluation ignores oracle labels`
- TO: `### Requirement: Evaluation ignores outcome labels`

## MODIFIED Requirements

### Requirement: Evaluation ignores outcome labels

The evaluator SHALL decide each transaction from policy context only: transaction identity and amount, employee and department attributes, merchant attributes, time, and precomputed features. It SHALL NOT read `riskOutcome`, `riskType`, `outcomeSource`, or `labelMaturedAt`; those labels SHALL be used only by metrics and optimizer scoring.

#### Scenario: Labels are absent from policy context

- **WHEN** a transaction is evaluated
- **THEN** the decision depends only on policy inputs and not on its outcome label

#### Scenario: Label changes do not change the decision

- **WHEN** two transactions have identical policy inputs but different outcome labels
- **THEN** they receive the same action and explanation

## ADDED Requirements

### Requirement: Risk-engine score does not affect evaluation

In this build the evaluator SHALL NOT read `riskScore`, `riskEngineVersion`, or `riskScoreAsOf`; no policy rule references them. Changing the score SHALL NOT change a decision or its explanation.

#### Scenario: Score changes do not change decisions

- **WHEN** two transactions have identical policy inputs but different risk scores
- **THEN** they receive the same action and explanation

#### Scenario: No policy rule references the score

- **WHEN** the fixed policy schema is inspected
- **THEN** it contains no risk-score condition or threshold
