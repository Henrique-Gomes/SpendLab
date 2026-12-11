# Spec Delta

## MODIFIED Requirements

### Requirement: Rows are pinned by feature version and cutoff

The simulator SHALL read only rows from ClickHouse matching the dataset's current `featureVersion` and occurring within the requested range, using `FINAL` or an equivalent dedupe. `asOf` SHALL default to the dataset's last ingested transaction time, `to` SHALL be capped at `asOf`, and `from` SHALL be optional. Rows SHALL be ordered by occurrence time ascending. The deduplicated rows present at request time SHALL define the analytics state.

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

- **WHEN** duplicate rows exist before a background merge
- **THEN** the `FINAL` view supplies one row per transaction to the replay
