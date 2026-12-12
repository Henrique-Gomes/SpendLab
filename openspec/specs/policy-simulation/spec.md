# policy-simulation Specification

## Purpose

Replays one policy version over the live feature rows and returns metrics, compact decisions, and flips in a single synchronous response.

## Requirements

### Requirement: Simulation is synchronous

`POST /api/simulate` SHALL perform the replay in the request and return the complete result with status 200. The response SHALL NOT contain a run id, job status, progress, or cancellation handle, and the system SHALL NOT require polling.

#### Scenario: Client receives the result directly

- **WHEN** a client posts a valid simulation request
- **THEN** the response is 200 and contains the metrics and decisions

#### Scenario: No job lifecycle exists

- **WHEN** a client inspects the simulation response
- **THEN** there is no run id, status URL, progress field, or cancel endpoint

### Requirement: Simulation input selects a policy and range

The request SHALL accept a required `policyVersionId`, an optional `baselineVersionId`, and optional `from`, `to`, and `asOf` timestamps. The simulator SHALL evaluate the requested policy version and, when a baseline is supplied, evaluate the same rows against the baseline version.

#### Scenario: Candidate without a baseline

- **WHEN** a client posts only `policyVersionId`
- **THEN** the system returns candidate metrics and decisions with no baseline metrics or flips

#### Scenario: Candidate with a baseline

- **WHEN** a client posts both `policyVersionId` and `baselineVersionId`
- **THEN** the system returns candidate and baseline metrics for the same rows

### Requirement: Rows are pinned by feature version and cutoff

The simulator SHALL read `FINAL` feature rows matching the current `featureVersion` and requested range from ClickHouse, plus the matching `FINAL` outcome rows from the replica. `asOf` SHALL default to the last ingested transaction time; `to` SHALL be capped at `asOf`; `from` SHALL be optional. Rows SHALL be ordered by occurrence time; the deduplicated rows plus outcomes SHALL define the replay state.

#### Scenario: Cutoff excludes later rows

- **WHEN** `asOf` is earlier than the dataset's last ingested transaction
- **THEN** rows after `asOf` are excluded from the result

#### Scenario: Date range filters rows

- **WHEN** `from` and `to` are supplied
- **THEN** only rows inside the inclusive range are evaluated

#### Scenario: Empty range returns an empty result

- **WHEN** the range matches no rows
- **THEN** the response contains zero total transactions and empty decisions

#### Scenario: Analytics rows define the replay

- **WHEN** ingestion is behind and rows are missing
- **THEN** the simulation evaluates the rows present and reports the lag

#### Scenario: FINAL dedupe defines the rows

- **WHEN** duplicate feature or outcome rows exist before a background merge
- **THEN** the `FINAL` views supply one logical row per key to the replay

### Requirement: Response includes dataset and version context

The response SHALL include the candidate policy version, the optional baseline version, and dataset metadata: feature version, fingerprint, row count, `asOf`, `from`, `to`, transaction watermark/lag, outcome watermark/lag, and label coverage. This context SHALL identify the data, outcome, and policy versions used.

#### Scenario: Dataset context is present

- **WHEN** a simulation succeeds
- **THEN** the response names the feature version, fingerprint, row count, cutoffs, both watermarks/lags, and coverage

#### Scenario: Baseline context is present when requested

- **WHEN** a baseline version is supplied
- **THEN** the response names the baseline version and its status

### Requirement: Decision mix metrics are returned

The response SHALL report total transactions and counts and rates for allow, review, and deny. The rates SHALL divide each count by the total number of evaluated rows.

#### Scenario: Decision counts sum to total

- **WHEN** a simulation evaluates 30,010 rows
- **THEN** allow plus review plus deny equals 30,010 and the rates sum to 1

#### Scenario: Review-heavy baseline is visible

- **WHEN** the seeded baseline policy is simulated
- **THEN** the review count and review rate show the baseline's review-heavy behavior

### Requirement: Risk metrics are returned

The response SHALL derive labels from `transaction_outcomes` and report bad approvals, bad-approval amount, bad-approval rate, false rejections, false-rejection rate, `labelAsOf`, labeled rows, unknown rows, and coverage. Unknown labels SHALL be excluded from label-dependent rates.

#### Scenario: Bad-approval rate uses allows as the denominator

- **WHEN** a policy allows 10,000 matured transactions and 1,180 carry bad labels
- **THEN** the bad-approval rate is 11.8 percent

#### Scenario: False rejection includes review and deny

- **WHEN** a matured clean-labeled transaction is reviewed
- **THEN** it counts as a false rejection

#### Scenario: Unknown labels are excluded

- **WHEN** a transaction's label has not matured
- **THEN** it is excluded from bad-approval and false-rejection rates and reported as unknown

### Requirement: Cost and coverage metrics are returned

The response SHALL report review cost as $12 per review plus $2 per deny, review precision as risky reviews divided by reviews, risk catch rate as caught risky transactions divided by expected risky transactions, and spend coverage as approved amount divided by total amount. It SHALL also report unnecessary reviews and their rate over total transactions.

#### Scenario: Review cost uses fixed unit costs

- **WHEN** a simulation produces 17,000 reviews and 1,000 denials
- **THEN** review cost is $206,000

#### Scenario: Spend coverage tracks approved amount

- **WHEN** approved transactions total $2 million of $4 million
- **THEN** spend coverage is 50 percent

### Requirement: Compact decisions cover every evaluated row

The response SHALL include one compact decision per evaluated row with transaction/employee/merchant identity, amount, action, reason, hits, baseline action, changed/story flags, label fields (`riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`) derived from the outcome replica, and the report-only risk-engine fields. The compact form SHALL be sufficient for the table without a second query per row.

#### Scenario: Table can render from the response

- **WHEN** the simulator UI receives a successful response
- **THEN** it can render the decision table from the compact decisions alone

#### Scenario: Comparison fields are present

- **WHEN** a baseline is supplied
- **THEN** each compact decision includes the baseline action and changed flag

### Requirement: Flips summarize action changes

When a baseline is supplied, the response SHALL report the total number of changed actions, counts of changes to allow, review, and deny, and a sample of at most 50 flips. Each flip SHALL include transaction identity, amount, employee and merchant names, category, from-action, to-action, and reason.

#### Scenario: Flips are counted by destination

- **WHEN** a candidate changes 11,246 transactions from review to allow
- **THEN** the flips summary reports the total and a to-allow count, and the sample contains at most 50 rows

#### Scenario: Sample is capped

- **WHEN** more than 50 actions change
- **THEN** the sample contains exactly 50 flips while the total remains the full count

### Requirement: Simulation is stateless

The simulator SHALL persist no results, decisions, or run records. The result SHALL exist only in the response, and re-running the same request SHALL recompute the same result from the live feature table.

#### Scenario: No result table is written

- **WHEN** a simulation completes
- **THEN** no run, decision, or result row is created

#### Scenario: Refresh loses the result

- **WHEN** the browser reloads after a simulation
- **THEN** the result is gone and must be recomputed

### Requirement: Simulation errors are explicit

The simulator SHALL return 400 for invalid payloads or a `from` value later than `to`, 404 for an unknown policy or baseline version, 422 when the dataset is not seeded, and 500 for an unexpected failure.

#### Scenario: Invalid range is rejected

- **WHEN** `from` is later than `to`
- **THEN** the system returns 400 with an invalid-range error

#### Scenario: Missing dataset is reported

- **WHEN** the feature metadata is absent
- **THEN** the system returns 422 with a dataset-not-seeded error

### Requirement: Simulator displays decisions and explanations

The simulator screen SHALL let the operator choose a policy version, optionally a baseline, and an optional date range; run the simulation; view metrics, decision mix, and flips; filter the decision table; page through decisions client-side; and open a decision drawer that loads the full check list from the single-transaction endpoint.

#### Scenario: Operator opens a decision

- **WHEN** the operator selects a row in the decision table
- **THEN** the drawer shows the verdict, reason, every check, and the feature values

#### Scenario: Operator compares versions

- **WHEN** a baseline is selected
- **THEN** the screen shows baseline metrics, changed counts, and the flips view

### Requirement: Simulation is deterministic

For the same feature rows, outcome replica state, feature version, cutoff, and policy versions, the simulator SHALL produce identical decisions, metrics, and flips. No wall-clock time or randomness SHALL affect the result.

#### Scenario: Repeat request is identical

- **WHEN** the same simulation request is sent twice against unchanged feature/outcome rows
- **THEN** the decisions and metrics are identical

#### Scenario: Baseline comparison is symmetric

- **WHEN** the candidate and baseline are swapped
- **THEN** the flip directions reverse and the metrics swap accordingly

#### Scenario: Changed analytics state is a different input

- **WHEN** transaction or outcome ingestion advances between requests
- **THEN** the results may differ and each response identifies its own watermarks

### Requirement: Single-transaction builder

The simulator SHALL provide a builder that lets an operator choose a policy version and every policy input, derive hour, day of week, and weekend from the occurrence timestamp, evaluate the hypothetical transaction, and display the action, reason, and full check list. The builder SHALL NOT persist the transaction or require a stored feature row, and its result SHALL be discarded on reload.

#### Scenario: Operator builds and evaluates

- **WHEN** the operator fills the form and submits it
- **THEN** the screen shows the action, reason, and every check for that input

#### Scenario: Time fields are derived

- **WHEN** the operator chooses an occurrence timestamp
- **THEN** the hour, day of week, and weekend flag are derived from it

#### Scenario: The builder is stateless

- **WHEN** the operator reloads after an evaluation
- **THEN** the hypothetical result is gone and no row was written

#### Scenario: Builder is reachable

- **WHEN** the operator opens the simulator
- **THEN** a link to the single-transaction builder is available

### Requirement: Decision drawer records outcomes

The simulator decision drawer SHALL offer Record outcome for the selected transaction, with its id prefilled and the data-screen form fields. It SHALL submit to the ledger outcome endpoint and show the accepted response and outcome lag while preserving the current result. A re-run SHALL show the derived label/metrics; the action SHALL NOT auto-evaluate a policy or mutate the current result.

#### Scenario: Drawer offers feedback

- **WHEN** the operator opens a decision
- **THEN** a Record outcome action is available with the transaction id prefilled

#### Scenario: Feedback is accepted

- **WHEN** the operator submits a valid outcome from the drawer
- **THEN** the accepted result and outcome lag are shown without mutating the current simulation result

#### Scenario: Re-run shows the derived label

- **WHEN** the outcome replica catches up and the simulation is re-run
- **THEN** the transaction's derived label and metrics reflect the new observation

#### Scenario: Feedback failure is visible

- **WHEN** the ledger rejects the feedback
- **THEN** the drawer shows the error and keeps the current result
