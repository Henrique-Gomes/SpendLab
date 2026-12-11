# spend-dataset Specification

## Purpose

Provides the deterministic seeded transaction history and the live flat feature rows that simulation and optimization read.

## Requirements

### Requirement: Seed identity is fixed

The seed SHALL use seed `1337`, feature version `features-v1`, and a 2025 window ending 2025-11-30. It SHALL create 30,010 transactions (29,992 base plus 10 story and 8 support rows), 107 employees, 207 merchants, 8 departments, and 9 merchant categories, for $4,640,582.00 total spend.

#### Scenario: Seed counts are reproducible

- **WHEN** the dataset is seeded from scratch
- **THEN** it contains 30,010 transactions, 107 employees, 207 merchants, 8 departments, and 9 categories

#### Scenario: Seed fingerprint is stable

- **WHEN** the dataset is regenerated with the same seed and feature version
- **THEN** the feature metadata fingerprint is `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb`

### Requirement: Every transaction has one live feature row

Each transaction SHALL have exactly one live `PolicyFeatureRow` keyed by `transactionId`, carrying the feature version and the policy inputs needed by the evaluator: identity, occurred time, amount and currency, employee and department attributes, merchant attributes, time features, spend aggregates, velocity and duplicate counts, z-score, new-merchant and country-mismatch flags, risk-engine score fields, derived outcome label fields, and the story flag.

#### Scenario: Feature row exists for each transaction

- **WHEN** the seed completes
- **THEN** the feature row count equals the transaction count

#### Scenario: Row is self-contained

- **WHEN** the simulator or optimizer reads a feature row
- **THEN** it can evaluate the transaction without joining employee, merchant, or department tables

### Requirement: Spend aggregates include the current transaction

The feature row SHALL include employee-daily, employee-monthly, department-monthly, and employee-category-monthly spend. Each aggregate SHALL include the current transaction's amount so that a monthly or daily cap applies to the spend including the purchase being evaluated.

#### Scenario: Monthly cap sees the current amount

- **WHEN** a transaction is the fifth purchase in a month
- **THEN** its employee-monthly spend includes that fifth amount

#### Scenario: Current amount is not double-counted later

- **WHEN** the next transaction is evaluated
- **THEN** its aggregate includes the prior transactions exactly once

### Requirement: Velocity and duplicate counts are prior-only

The feature row SHALL include employee transaction counts for 24 hours and 7 days, employee-merchant count for 30 days, and the duplicate count for 48 hours. These counts SHALL exclude the current transaction and SHALL count only prior rows in their windows.

#### Scenario: First transaction has zero counts

- **WHEN** an employee has no prior transactions in the window
- **THEN** the velocity and duplicate counts are zero

#### Scenario: Current row is excluded

- **WHEN** a transaction is evaluated
- **THEN** its own amount and timestamp do not increment its velocity or duplicate counts

### Requirement: Behavior features are precomputed

The feature row SHALL include the amount z-score, new-merchant flag, and country-mismatch flag. The z-score SHALL use prior employee and category amounts and SHALL be zero when fewer than three priors exist. The new-merchant flag SHALL be true when the employee has no prior purchase at the merchant, and the country-mismatch flag SHALL be true when the merchant country differs from the employee country.

#### Scenario: Sparse history yields zero z-score

- **WHEN** an employee has fewer than three prior amounts in the category
- **THEN** the amount z-score is zero

#### Scenario: First merchant purchase is new

- **WHEN** an employee has no prior transaction at a merchant
- **THEN** the new-merchant flag is true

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

### Requirement: Reset truncates and reseeds

`POST /api/data/reset` SHALL truncate the seeded dataset and reseed it, restoring the transaction counts, feature rows, fingerprint, and baseline policy. Reset SHALL discard draft policy versions. A successful reset SHALL return 200 with a summary; a failure SHALL return 500.

#### Scenario: Reset restores the baseline

- **WHEN** an operator resets the sandbox
- **THEN** the counts and fingerprint match a fresh seed and draft versions are gone

#### Scenario: Reset failure is visible

- **WHEN** the seed fails
- **THEN** the endpoint returns 500 with a seed-failure error

### Requirement: Data summary reports the sandbox

`GET /api/data/summary` SHALL return dataset metadata, the active policy and version with stored metrics and config hash, and transaction counts, total amount, first and last timestamps, and story count. The summary SHALL be derived from the live tables and SHALL NOT require a run record.

#### Scenario: Summary matches the seed

- **WHEN** a client requests the data summary after seeding
- **THEN** the counts, amount, window, and story count match the seeded dataset

#### Scenario: Missing seed is represented

- **WHEN** the dataset is not seeded
- **THEN** the summary reports no dataset metadata instead of failing

### Requirement: Dataset is live, not a snapshot

The dataset SHALL be one live feature table with no dataset version, no per-row version, no READY/v2 promotion, and no snapshot files. Simulation and optimization SHALL pin the feature version plus an `occurredAt` cutoff instead of copying the dataset.

#### Scenario: No snapshot artifact exists

- **WHEN** the dataset is seeded or reset
- **THEN** no dataset file or snapshot directory is created

#### Scenario: Cutoff replaces a dataset version

- **WHEN** a simulation or optimization pins the data
- **THEN** it uses the feature version and an as-of timestamp rather than a dataset version

### Requirement: Dataset generation is deterministic

The seed SHALL use a fixed pseudo-random generator and fixed dates, never `Math.random` or `Date.now`. The same seed and feature version SHALL produce identical rows, counts, and fingerprint.

#### Scenario: Regeneration is identical

- **WHEN** the seed runs twice from scratch
- **THEN** both runs produce the same fingerprint and row count

#### Scenario: No wall-clock input

- **WHEN** the seed runs on different days
- **THEN** the generated transaction timestamps and metrics are unchanged
