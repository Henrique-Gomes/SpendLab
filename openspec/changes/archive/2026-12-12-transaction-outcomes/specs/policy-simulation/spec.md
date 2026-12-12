# Spec Delta

## MODIFIED Requirements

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

### Requirement: Compact decisions cover every evaluated row

The response SHALL include one compact decision per evaluated row with transaction/employee/merchant identity, amount, action, reason, hits, baseline action, changed/story flags, label fields (`riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`) derived from the outcome replica, and the report-only risk-engine fields. The compact form SHALL be sufficient for the table without a second query per row.

#### Scenario: Table can render from the response

- **WHEN** the simulator UI receives a successful response
- **THEN** it can render the decision table from the compact decisions alone

#### Scenario: Comparison fields are present

- **WHEN** a baseline is supplied
- **THEN** each compact decision includes the baseline action and changed flag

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

## ADDED Requirements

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

