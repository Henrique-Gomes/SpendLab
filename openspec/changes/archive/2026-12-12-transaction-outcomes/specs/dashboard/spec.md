# Spec Delta

## MODIFIED Requirements

### Requirement: Dashboard shows label coverage

The dashboard and data screen SHALL show `labelAsOf`, labeled rows, unknown rows, and coverage derived from the outcome replica. They SHALL also show the outcome watermark/lag. When coverage is below 100 percent, the screen SHALL identify the dataset as partially labeled and SHALL NOT present unknown rows as clean or bad.

#### Scenario: Full coverage is shown

- **WHEN** the label date matures every seeded transaction
- **THEN** the dashboard reports 100 percent coverage

#### Scenario: Partial coverage is visible

- **WHEN** the label date leaves some rows unknown
- **THEN** the dashboard shows the labeled, unknown, and coverage values and marks the dataset as partially labeled

#### Scenario: Outcome lag is visible

- **WHEN** outcome events remain unconsumed
- **THEN** the dashboard shows the outcome watermark and lag

### Requirement: Data screen shows feature metadata and reset

The data screen SHALL show ledger transaction, spend, employee, and merchant counts; analytics feature-row count; outcome-row count; policy-version count; feature version, seed, last transaction date, fingerprint, seeded date; transaction/outcome watermark, processed counts, and lag; and a reset action that warns drafts will be lost. Dataset lifecycle behavior SHALL follow the dataset capability.

#### Scenario: Data screen matches the seed

- **WHEN** an operator opens the data screen after seeding and draining
- **THEN** the counts, metadata, both lags, and label coverage match the seeded dataset

#### Scenario: Reset warning is visible

- **WHEN** the operator views the reset action
- **THEN** the screen states that drafts will be lost

#### Scenario: Pipeline lag is shown

- **WHEN** transaction or outcome ingestion is behind
- **THEN** the data screen shows the relevant ledger/analytics totals and lag

### Requirement: Dashboard shows story rows

The dashboard SHALL show up to seven story transactions ordered by occurrence time descending, with date, employee, merchant, category, amount, derived outcome (`riskOutcome` and `outcomeSource`), the report-only risk-engine score, and label maturity status. The outcome fields SHALL come from the read-time outcome join.

#### Scenario: Story rows are present

- **WHEN** the seeded dataset is active
- **THEN** the story table shows at least one row with its derived outcome and risk score

#### Scenario: Story rows are capped

- **WHEN** more than seven story rows exist
- **THEN** the dashboard shows at most seven

## ADDED Requirements

### Requirement: Data screen exposes outcome feedback

The data screen SHALL provide an outcome-feedback panel with a transaction id, source, outcome, risk type, and observed time. It SHALL submit to `POST /transactions/:id/outcomes` via the `/ledger` proxy and show the accepted response, the outcome watermark/lag, and the updated label coverage. It SHALL NOT evaluate a policy, update a feature row, or present the label as changed before the outcome replica contains the outcome.

#### Scenario: An outcome can be recorded

- **WHEN** the operator submits a valid transaction/source/outcome/risk-type/observed-at
- **THEN** the ledger accepts the observation and the panel shows the accepted result

#### Scenario: Replica lag is visible

- **WHEN** the source accepts the outcome before the replica catches up
- **THEN** the panel shows the outcome lag and does not claim the label has changed

#### Scenario: Invalid feedback is rejected

- **WHEN** the transaction is unknown or the source/outcome/risk type is invalid
- **THEN** the panel shows the error and records nothing

#### Scenario: No policy is evaluated

- **WHEN** an outcome is recorded from the data screen
- **THEN** no policy decision is computed or stored

