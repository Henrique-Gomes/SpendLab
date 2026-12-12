# Spec Delta

## MODIFIED Requirements

### Requirement: Outcome events are generated deterministically

The seed SHALL generate outcome observations from the transaction risk process with fixed delays and no wall-clock or random input, append them to the ledger `transaction_outcomes` table, and publish one `OutcomeObserved` v1 event per observation. The same seed and feature version SHALL produce identical rows and events.

#### Scenario: Risky transaction gets a bad outcome

- **WHEN** a seeded transaction carries a review or deny risk label
- **THEN** a chargeback or audit finding exists with `observedAt` equal to its occurrence time plus 90 days

#### Scenario: Cleared block gets an override

- **WHEN** the seeded baseline reviews or denies an allow-labeled transaction
- **THEN** a manager override event exists for it

#### Scenario: Regeneration is identical

- **WHEN** the seed runs twice from scratch
- **THEN** both runs produce the same outcome rows, events, and label dates

### Requirement: Labels are derived as of a label date

A transaction's label SHALL be derived at read time from its `transaction_outcomes` rows and a label date: `bad` when a bad outcome is observed at or before the date, `clean` when its 90-day window has elapsed with no bad outcome, and `unknown` while the window is open. Each label SHALL carry `riskType`, `outcomeSource`, and `labelMaturedAt`. The feature row SHALL NOT store label columns.

#### Scenario: Matured transaction is labeled

- **WHEN** the label date is after a transaction's occurrence time plus 90 days
- **THEN** its `riskOutcome` is `bad` or `clean`

#### Scenario: Immature transaction is unknown

- **WHEN** the label date is inside a transaction's 90-day window
- **THEN** its `riskOutcome` is `unknown`

#### Scenario: Label provenance is exposed

- **WHEN** a label is read
- **THEN** it names its source (`chargeback`, `audit_finding`, `manager_override`, `assumed_clean`, or `pending`) and its maturity time

## ADDED Requirements

### Requirement: Outcomes have a source of truth and an analytics replica

`db-ledger.transaction_outcomes` SHALL be the authoritative append-only table of transaction observations. `clickhouse.transaction_outcomes` SHALL be the derived analytics replica used by the read path. The feature rows SHALL NOT contain outcome-label columns. The replica MAY lag; the Postgres source SHALL remain the durable record and the read result SHALL identify the replica's outcome watermark/lag.

#### Scenario: Source and replica are distinct

- **WHEN** an outcome is recorded
- **THEN** it is committed to the Postgres source and later appended to the ClickHouse replica

#### Scenario: Replica lag is visible

- **WHEN** the outcome consumer is behind
- **THEN** health/summary report the outcome watermark and lag

#### Scenario: Feature rows are label-free

- **WHEN** a feature row is read
- **THEN** it contains policy inputs and risk-engine fields but no `riskOutcome`, `outcomeSource`, `labelMaturedAt`, or `riskType`

### Requirement: Outcome feedback is append-only

`POST /transactions/:id/outcomes` SHALL append one observation with `source`, `outcome`, `riskType`, and `observedAt` (plus optional amount) for an existing transaction, return 201, and publish `OutcomeObserved` v1. Invalid payloads SHALL return 400 and an unknown transaction 404. Outcomes SHALL never update a feature row or an existing outcome; later observations change the as-of label view only.

#### Scenario: Feedback appends an observation

- **WHEN** a client posts a valid outcome for a transaction
- **THEN** a new source row exists and an outcome event is published

#### Scenario: Multiple observations are possible

- **WHEN** a transaction receives more than one observation
- **THEN** all rows are retained and the as-of label derivation applies the documented precedence

#### Scenario: No feature-row rewrite

- **WHEN** an outcome is recorded
- **THEN** no `policy_feature_rows` row is updated
