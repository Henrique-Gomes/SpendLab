# Spec Delta

## RENAMED Requirements

- FROM: `### Requirement: Oracle labels are isolated`
- TO: `### Requirement: Outcome labels are isolated`

## MODIFIED Requirements

### Requirement: Outcome labels are isolated

The feature row SHALL expose the as-of label fields `riskOutcome`, `riskType`, `outcomeSource`, and `labelMaturedAt`, derived from outcome events. These labels SHALL NOT enter `PolicyContext` or the evaluator. They SHALL be used only by metrics and optimizer scoring.

#### Scenario: Evaluator cannot see labels

- **WHEN** a transaction is evaluated
- **THEN** the decision is unchanged if its outcome label is altered

#### Scenario: Metrics use labels

- **WHEN** metrics are computed
- **THEN** bad approvals and false rejections are derived from matured outcome labels

#### Scenario: Unknown labels are represented

- **WHEN** a transaction's maturity window has not elapsed
- **THEN** its label is `unknown` and it is excluded from label-dependent rates

### Requirement: Every transaction has one live feature row

Each transaction delivered to analytics SHALL have exactly one live `PolicyFeatureRow` keyed by `transactionId`, carrying the feature version and the policy inputs needed by the evaluator: identity, occurred time, amount and currency, employee and department attributes, merchant attributes, time features, spend aggregates, velocity and duplicate counts, z-score, new-merchant and country-mismatch flags, risk-engine score fields, derived outcome label fields, and the story flag.

#### Scenario: Feature row exists for each transaction

- **WHEN** the seed's events are fully drained
- **THEN** the analytics feature row count equals the ledger transaction count

#### Scenario: Row is self-contained

- **WHEN** the simulator or optimizer reads a feature row
- **THEN** it can evaluate the transaction without joining employee, merchant, or department tables

#### Scenario: Loss leaves a gap

- **WHEN** an event is never delivered
- **THEN** no feature row exists for that transaction and the analytics count is lower than the ledger count
