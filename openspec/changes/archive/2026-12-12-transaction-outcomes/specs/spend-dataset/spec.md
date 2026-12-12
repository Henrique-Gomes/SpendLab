# Spec Delta

## MODIFIED Requirements

### Requirement: Seed identity is fixed

The seed SHALL use seed `1337`, feature version `features-v1`, and a 2025 window ending 2025-11-30. It SHALL load 30,010 transactions, 107 employees, 207 merchants, 8 departments, and 9 merchant categories into the ledger through the ingest path, publish one `TransactionCreated` per transaction, write the documented outcome observations to `transaction_outcomes`, and publish one `OutcomeObserved` per observation. The ledger-side fingerprint SHALL be stable.

#### Scenario: Seed counts are reproducible

- **WHEN** the dataset is seeded from scratch
- **THEN** the ledger contains 30,010 transactions, 107 employees, 207 merchants, 8 departments, and 9 categories

#### Scenario: Seed fingerprint is stable

- **WHEN** the dataset is regenerated with the same seed and feature version
- **THEN** the ledger fingerprint is `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb`

#### Scenario: Seed events are published

- **WHEN** the seed loads the ledger
- **THEN** transaction and outcome events are enqueued for the seeded rows

### Requirement: Every transaction has one live feature row

Each transaction delivered to analytics SHALL have exactly one live `PolicyFeatureRow` keyed by `transactionId`, carrying the feature version and the policy inputs needed by the evaluator. It SHALL NOT carry `riskOutcome`, `outcomeSource`, `labelMaturedAt`, or `riskType`; those SHALL be derived from `transaction_outcomes` at read time.

#### Scenario: Feature row exists for each transaction

- **WHEN** the seed's events are fully drained
- **THEN** the analytics feature row count equals the ledger transaction count

#### Scenario: Row is self-contained

- **WHEN** the simulator or optimizer reads a feature row
- **THEN** it can evaluate the transaction without joining employee, merchant, or department tables

#### Scenario: Loss leaves a gap

- **WHEN** an event is never delivered
- **THEN** no feature row exists for that transaction and the analytics count is lower than the ledger count

### Requirement: Outcome labels are isolated

The feature row SHALL NOT expose outcome labels. Label fields `riskOutcome`, `riskType`, `outcomeSource`, and `labelMaturedAt` SHALL be derived at read time from `transaction_outcomes` and the label date. They SHALL NOT enter `PolicyContext` or the evaluator and SHALL be used only by metrics and optimizer scoring.

#### Scenario: Evaluator cannot see labels

- **WHEN** a transaction is evaluated
- **THEN** the decision is unchanged if its outcome label is altered

#### Scenario: Metrics use labels

- **WHEN** metrics are computed
- **THEN** bad approvals and false rejections are derived from matured outcome labels

#### Scenario: Unknown labels are represented

- **WHEN** a transaction's maturity window has not elapsed
- **THEN** its label is `unknown` and it is excluded from label-dependent rates

### Requirement: Reset truncates and reseeds

Reset SHALL purge queued events, truncate the ClickHouse feature and outcome tables, clear control-store drafts, then truncate the ledger including outcome rows and reseed through the ingest/feedback paths, restoring counts, rows after a drain, fingerprint, and baseline policy. A successful reset SHALL return 200; a failure SHALL return 500.

#### Scenario: Reset restores the baseline

- **WHEN** an operator resets the sandbox and drains ingestion
- **THEN** the ledger/ClickHouse counts, fingerprint, and draft state match a fresh seed

#### Scenario: Reset removes drafts

- **WHEN** an operator resets the sandbox
- **THEN** draft policy versions are gone

#### Scenario: Reset failure is visible

- **WHEN** the seed or a service reset step fails
- **THEN** the operation returns 500 with a reset-failure error

### Requirement: Data summary reports the sandbox

`GET /api/data/summary` SHALL return analytics dataset metadata, the active policy and version, transaction counts/amount/window/story count, pipeline state (ledger totals, transaction/outcome watermarks, processed counts, lags), and the derived label coverage. It SHALL be derived from live tables and SHALL NOT require a run record.

#### Scenario: Summary matches the seed

- **WHEN** a client requests the data summary after seeding and draining
- **THEN** counts, amount, window, story count, both lag values, and label coverage match the seed

#### Scenario: Missing seed is represented

- **WHEN** the dataset is not seeded
- **THEN** the summary reports no dataset metadata instead of failing

#### Scenario: Pending ingestion is reported

- **WHEN** events remain queued
- **THEN** the summary reports positive transaction/outcome lag as applicable

### Requirement: Dataset generation is deterministic

The seed SHALL use a fixed pseudo-random generator and fixed dates, never `Math.random` or `Date.now`. The same seed and feature version SHALL produce identical ledger rows, outcome rows, counts, and fingerprint. After a complete drain, the ClickHouse feature rows and outcome rows SHALL match their references exactly.

#### Scenario: Regeneration is identical

- **WHEN** the seed runs twice from scratch
- **THEN** both runs produce the same ledger fingerprint, feature rows, and outcome rows

#### Scenario: Analytics parity after drain

- **WHEN** the seeded event stream is fully drained
- **THEN** the ClickHouse feature and outcome rows match their references

#### Scenario: No wall-clock input

- **WHEN** the seed runs on different days
- **THEN** the generated rows and labels are unchanged

### Requirement: Manual transactions use the live ingest path

A transaction created by the data-screen builder SHALL be persisted in `db-ledger` and published as a `TransactionCreated` v1 event. After consumption it SHALL have exactly one `PolicyFeatureRow`; labels SHALL be derived from outcomes at read time; a manual transaction with no outcome SHALL be `unknown`/pending and SHALL NOT be counted as clean or bad. Reset removes it.

#### Scenario: Manual transaction produces one feature row

- **WHEN** the seeded stack receives a manual transaction and the event is consumed
- **THEN** the analytics store has one feature row for its id and counts increase by one

#### Scenario: Manual transaction is available to simulation

- **WHEN** a simulation selects the feature version and range that include the manual transaction
- **THEN** it evaluates that row against the explicitly selected policy version

#### Scenario: Labels are not fabricated

- **WHEN** the manual transaction has no outcome rows
- **THEN** its derived label is unknown/pending and it is not counted as clean or bad

#### Scenario: Reset removes the manual row

- **WHEN** the sandbox is reset
- **THEN** the manual transaction, feature row, and its outcomes are removed
