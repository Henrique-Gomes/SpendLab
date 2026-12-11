# Spec Delta

## MODIFIED Requirements

### Requirement: Rows are pinned by feature version and cutoff

The simulator SHALL read only rows from the analytics store matching the dataset's current `featureVersion` and occurring within the requested range. `asOf` SHALL default to the dataset's last ingested transaction time, `to` SHALL be capped at `asOf`, and `from` SHALL be optional. Rows SHALL be ordered by occurrence time ascending. The deduplicated rows present at request time SHALL define the analytics state.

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

### Requirement: Response includes dataset and version context

The response SHALL include the candidate policy version, the optional baseline version, and dataset metadata: feature version, fingerprint, row count, `asOf`, `from`, `to`, ingest watermark, and lag. This context SHALL identify the exact data and policy versions used for the replay.

#### Scenario: Dataset context is present

- **WHEN** a simulation succeeds
- **THEN** the response names the feature version, fingerprint, row count, cutoffs, watermark, and lag

#### Scenario: Baseline context is present when requested

- **WHEN** a baseline version is supplied
- **THEN** the response names the baseline version and its status

### Requirement: Simulation is deterministic

For the same analytics rows, feature version, cutoff, policy versions, and cutoff, the simulator SHALL produce identical decisions, metrics, and flips. No wall-clock time or randomness SHALL affect the result.

#### Scenario: Repeat request is identical

- **WHEN** the same simulation request is sent twice against unchanged analytics rows
- **THEN** the decisions and metrics are identical

#### Scenario: Baseline comparison is symmetric

- **WHEN** the candidate and baseline are swapped
- **THEN** the flip directions reverse and the metrics swap accordingly

#### Scenario: Changed analytics state is a different input

- **WHEN** ingestion has advanced between two requests
- **THEN** the results may differ and each response identifies its own watermark
