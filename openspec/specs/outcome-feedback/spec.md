# outcome-feedback Specification

## Purpose

Defines deterministic observed outcomes with a 90-day maturation window, the as-of label view derived from them, the boundary between decision-time risk-engine scores and post-hoc labels, and the rules by which metrics and the optimizer consume matured labels.

## Requirements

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

### Requirement: Label assumptions are explicit

The model SHALL expose its simplifying assumptions: matured unflagged transactions are treated as clean, blocks without overrides are assumed correct, missing outcomes are independent of the policy, and the risk-engine score is an imperfect decision-time estimate that never defines labels. The label view SHALL be derived only from outcome events and fixed rules.

#### Scenario: Assumptions are documented

- **WHEN** an operator reads the dataset documentation
- **THEN** the maturity window, clean assumption, block assumption, ignored-bias assumption, and score-is-not-a-label assumption are stated

#### Scenario: No scoring model labels the data

- **WHEN** labels are derived
- **THEN** only stored outcome events are used and the risk score is not consulted

### Requirement: Risk-engine score is a decision-time input

The feature row SHALL carry `riskScore` (0–100), `riskEngineVersion`, and `riskScoreAsOf`, produced by a simulated external risk engine from signals the policy system does not see. The score SHALL be snapshotted at or before the transaction time and SHALL be imperfect by construction; it SHALL NOT define `riskOutcome`.

#### Scenario: Score is stored with provenance

- **WHEN** a feature row is built
- **THEN** it contains the score, the engine version, and the score's as-of time

#### Scenario: Score does not define labels

- **WHEN** a transaction's risk score changes
- **THEN** its `riskOutcome` and label maturity are unchanged

#### Scenario: No future leakage

- **WHEN** a score is read for a decision
- **THEN** `riskScoreAsOf` is at or before the transaction's occurrence time

### Requirement: Risk-engine score is report-only in this build

This build SHALL NOT include `riskScore`, `riskEngineVersion`, or `riskScoreAsOf` in `PolicyContext` or the evaluator, and SHALL NOT expose the score as an optimizer knob. Changing the score SHALL NOT change a decision or its explanation.

#### Scenario: Score changes do not change decisions

- **WHEN** two transactions have identical policy inputs but different risk scores
- **THEN** they receive the same action and explanation

#### Scenario: No score knob exists

- **WHEN** a client inspects the optimizer knobs
- **THEN** no knob references the risk score or the risk engine

### Requirement: Risk-score calibration is reported

The data summary and dashboard SHALL report, for matured labeled rows, the count and bad-approval rate per risk-score band and the `riskEngineVersion` used. Calibration SHALL be diagnostic only and SHALL NOT alter the primary metrics or labels.

#### Scenario: Calibration shows imperfection

- **WHEN** calibration is computed
- **THEN** each band reports its matured rows and bad-approval rate without perfectly separating bad from clean

#### Scenario: Primary metrics are unaffected

- **WHEN** calibration is reported
- **THEN** review, bad-approval, and false-rejection metrics keep their matured-label definitions

### Requirement: Coverage and unknowns are reported

Dataset metadata, data summary, and health SHALL report `labelAsOf`, total rows, labeled rows, unknown rows, and coverage (labeled rows divided by total rows). The default maturity window SHALL be 90 days.

#### Scenario: Default date labels everything

- **WHEN** the label date is 2026-02-28
- **THEN** coverage is 100 percent for the seeded dataset

#### Scenario: Earlier date leaves unknowns

- **WHEN** the label date is earlier than some occurrence times plus 90 days
- **THEN** those rows are unknown and coverage is below 100 percent

#### Scenario: Partial coverage is visible

- **WHEN** a client requests the data summary
- **THEN** it receives labeled, unknown, and coverage values

### Requirement: Metrics use matured labels

Bad approvals SHALL count matured `bad` transactions that were allowed, and the bad-approval rate SHALL divide by matured allows. False rejections SHALL count matured `clean` transactions that were reviewed or denied, and the false-rejection rate SHALL divide by matured rows. Unknown rows SHALL be excluded from both rates and reported; decision-mix counts SHALL still cover every evaluated row.

#### Scenario: Bad approvals ignore unknown rows

- **WHEN** an allowed transaction has an unknown label
- **THEN** it is not counted as a bad approval and is reported as unknown

#### Scenario: False rejections use clean labels

- **WHEN** a matured clean transaction is reviewed or denied
- **THEN** it counts as a false rejection

#### Scenario: Decision mix still covers all rows

- **WHEN** metrics are computed over all evaluated rows
- **THEN** allow, review, and deny counts still sum to the evaluated total

### Requirement: Optimizer consumes matured labels

The optimizer SHALL restrict search and validation to rows whose label has matured at `labelAsOf`, and SHALL exclude unknown rows from guardrails and scoring. When the matured labeled population is insufficient, it SHALL return 422 with `INSUFFICIENT_LABELED_DATA`.

#### Scenario: Immature rows are excluded

- **WHEN** the label date leaves some rows unknown
- **THEN** the optimizer evaluates only matured rows

#### Scenario: Insufficient labels are rejected

- **WHEN** fewer matured labeled rows exist than the minimum
- **THEN** the optimizer returns 422

#### Scenario: Label metadata is returned

- **WHEN** an optimization completes
- **THEN** the result reports `labelAsOf`, labeled rows, unknown rows, and coverage

### Requirement: Default demo preserves the distribution

With the default label date of 2026-02-28, every seeded transaction SHALL be matured and the derived label distribution SHALL reproduce the reference distribution. An earlier label date SHALL reduce coverage without changing the seed identity or fingerprint contract.

#### Scenario: Default date keeps the demo numbers

- **WHEN** the sandbox is seeded and optimized at the default label date
- **THEN** the documented review, bad-approval, and deny numbers remain comparable

#### Scenario: Earlier date changes only coverage

- **WHEN** the same seed is labeled at an earlier date
- **THEN** recent rows become unknown and the ledger fingerprint is unchanged

### Requirement: Evaluator remains label-blind

`PolicyContext` and the evaluator SHALL NOT include or read `riskOutcome`, `riskType`, `outcomeSource`, or `labelMaturedAt`. Labels SHALL be used only by metrics and optimizer scoring.

#### Scenario: Label changes do not change decisions

- **WHEN** two transactions have identical policy inputs but different outcome labels
- **THEN** they receive the same action and explanation

#### Scenario: Context excludes outcomes

- **WHEN** a transaction is evaluated
- **THEN** no outcome field is present in its policy context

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
