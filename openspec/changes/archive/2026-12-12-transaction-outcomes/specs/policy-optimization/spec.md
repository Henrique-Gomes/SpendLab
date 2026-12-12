# Spec Delta

## MODIFIED Requirements

### Requirement: Optimizer uses matured labels

The optimizer SHALL derive labels from the ClickHouse `transaction_outcomes` replica and restrict search and validation to rows whose label has matured at `labelAsOf`. Unknown rows SHALL be excluded from guardrails and scoring. When the matured labeled population is insufficient, it SHALL return 422 with `INSUFFICIENT_LABELED_DATA`.

#### Scenario: Immature rows are excluded

- **WHEN** the label date leaves some rows unknown
- **THEN** the optimizer evaluates only matured rows

#### Scenario: Default date matches the fixture

- **WHEN** a request omits the label date
- **THEN** the optimizer uses 2026-02-28

#### Scenario: Insufficient labels are rejected

- **WHEN** fewer matured labeled rows exist than the minimum
- **THEN** the optimizer returns 422

#### Scenario: Label metadata is returned

- **WHEN** an optimization completes
- **THEN** the result reports `labelAsOf`, labeled rows, unknown rows, coverage, and the outcome watermark/lag used

### Requirement: Optimizer reports label metadata

The result and dataset metadata SHALL report `labelAsOf`, labeled rows, unknown rows, coverage, the outcome watermark, and the outcome lag. These values SHALL identify the label population and outcome replica state used for the search.

#### Scenario: Result reports label state

- **WHEN** an optimization completes
- **THEN** the result includes `labelAsOf`, labeled rows, unknown rows, coverage, and outcome state

#### Scenario: Changing the date changes the population

- **WHEN** the same request uses an earlier label date
- **THEN** fewer rows are labeled and the reported coverage is lower

### Requirement: Result reports the full optimization contract

The response SHALL include baseline/candidate configs with train/validation/full metrics; hash; score; feasibility/reductions/deltas; diffs; flips; history; warnings; budget; knobs; thresholds; seed; algorithm version; and dataset metadata with transaction/outcome watermarks and lags. The baseline score SHALL be 100; the candidate review score SHALL be candidate/baseline full-dataset review rate × 100.

#### Scenario: Result can be replayed

- **WHEN** a client inspects a successful result
- **THEN** it can identify the baseline, candidate config, dataset, transaction/outcome watermarks, seed, algorithm version, and budget

#### Scenario: Candidate score is normalized to the baseline

- **WHEN** the candidate has 20.4 percent review and the baseline has 57.9 percent
- **THEN** the candidate score is approximately 35.2

#### Scenario: Stale analytics is visible

- **WHEN** transaction or outcome ingestion lags during an optimization
- **THEN** the result reports both watermarks/lags used for the search
