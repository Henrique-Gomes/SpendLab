# Spec Delta

## MODIFIED Requirements

### Requirement: Seed identity is fixed

The seed SHALL use seed `1337`, feature version `features-v1`, and a 2025 window ending 2025-11-30. It SHALL load 30,010 transactions (29,992 base plus 10 story and 8 support rows), 107 employees, 207 merchants, 8 departments, and 9 merchant categories into the ledger through the ingest path, for $4,640,582.00 total spend, and SHALL publish one event per transaction. The ledger-side fingerprint SHALL be stable.

#### Scenario: Seed counts are reproducible

- **WHEN** the dataset is seeded from scratch
- **THEN** the ledger contains 30,010 transactions, 107 employees, 207 merchants, 8 departments, and 9 categories

#### Scenario: Seed fingerprint is stable

- **WHEN** the dataset is regenerated with the same seed and feature version
- **THEN** the ledger fingerprint is `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb`

#### Scenario: Seed events are published

- **WHEN** the seed loads the ledger
- **THEN** one `TransactionCreated` event per transaction is enqueued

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

### Requirement: Reset truncates and reseeds

Reset SHALL purge queued events, truncate the ClickHouse feature table, and clear control-store drafts, then truncate and reseed the ledger through the ingest path and republish its events, restoring ledger counts, analytics rows after a drain, fingerprint, and baseline policy. A successful reset SHALL return 200 with a summary; a failure SHALL return 500.

#### Scenario: Reset restores the baseline

- **WHEN** an operator resets the sandbox and drains ingestion
- **THEN** the ledger and analytics counts, fingerprint, and draft state match a fresh seed

#### Scenario: Reset removes drafts

- **WHEN** an operator resets the sandbox
- **THEN** draft policy versions are gone

#### Scenario: Reset failure is visible

- **WHEN** the seed or a service reset step fails
- **THEN** the operation returns 500 with a reset-failure error

### Requirement: Data summary reports the sandbox

`GET /api/data/summary` SHALL return analytics dataset metadata, the active policy and version with stored metrics and configuration hash, analytics transaction counts, total amount, first and last timestamps, story count, and pipeline state: ledger totals, processed events, and lag. The summary SHALL be derived from the live tables and SHALL NOT require a run record.

#### Scenario: Summary matches the seed

- **WHEN** a client requests the data summary after seeding and draining
- **THEN** the counts, amount, window, story count, and zero lag match the seeded dataset

#### Scenario: Missing seed is represented

- **WHEN** the dataset is not seeded
- **THEN** the summary reports no dataset metadata instead of failing

#### Scenario: Pending ingestion is reported

- **WHEN** events remain queued
- **THEN** the summary reports the ledger totals, processed events, and positive lag

### Requirement: Dataset generation is deterministic

The seed SHALL use a fixed pseudo-random generator and fixed dates, never `Math.random` or `Date.now`. The same seed and feature version SHALL produce identical ledger rows, counts, and fingerprint. After a complete drain, the analytics feature rows, queried with `FINAL` dedupe, SHALL match the reference feature rows exactly.

#### Scenario: Regeneration is identical

- **WHEN** the seed runs twice from scratch
- **THEN** both runs produce the same ledger fingerprint and row count

#### Scenario: Analytics parity after drain

- **WHEN** the seeded event stream is fully drained
- **THEN** the analytics rows queried with `FINAL` dedupe match the reference feature rows

#### Scenario: No wall-clock input

- **WHEN** the seed runs on different days
- **THEN** the generated transaction timestamps and metrics are unchanged
