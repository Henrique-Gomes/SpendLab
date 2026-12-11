# Spec Delta

## MODIFIED Requirements

### Requirement: Guardrails constrain the candidate

The candidate SHALL satisfy four constraints on both train and validation over matured labeled rows: review reduction of at least the minimum; bad-approval rate (per matured allow) at most the baseline times one plus the relative maximum; false-rejection rate (per matured row) at most the baseline plus the delta; and deny rate at most the baseline plus the delta. A candidate violating any constraint SHALL be reported as infeasible.

#### Scenario: Bad-approval guardrail blocks a candidate

- **WHEN** a candidate raises the bad-approval rate of matured allows beyond the allowed relative increase
- **THEN** the candidate is infeasible and the violation is reported

#### Scenario: Validation violation is reported

- **WHEN** a candidate passes on train but fails the review-reduction threshold on validation
- **THEN** the result is infeasible and names the validation violation

### Requirement: Optimization errors are explicit

The optimizer SHALL return 404 for an unknown baseline version, 422 when the dataset is not seeded, has insufficient rows, or has an insufficient matured labeled population, 400 when no valid knob is selected, and 500 for an unexpected failure.

#### Scenario: Unknown baseline is rejected

- **WHEN** a client posts a baseline version id that does not exist
- **THEN** the system returns 404

#### Scenario: No knobs is rejected

- **WHEN** a client selects only unknown knob ids
- **THEN** the system returns 400

#### Scenario: Insufficient labels are rejected

- **WHEN** the matured labeled population is below the minimum
- **THEN** the system returns 422 with `INSUFFICIENT_LABELED_DATA`

## ADDED Requirements

### Requirement: Optimizer uses matured labels

The optimizer SHALL restrict search and validation to rows whose label has matured at `labelAsOf`. Immature and unknown rows SHALL be excluded from guardrails and metrics. The request SHALL accept an optional label date and default it to 2026-02-28.

#### Scenario: Immature rows are excluded

- **WHEN** the label date leaves some rows unknown
- **THEN** those rows are excluded from the search and its metrics

#### Scenario: Default date matches the fixture

- **WHEN** a request omits the label date
- **THEN** the optimizer uses 2026-02-28

### Requirement: Optimizer reports label metadata

The result and dataset metadata SHALL report `labelAsOf`, labeled rows, unknown rows, and coverage. These values SHALL identify the label population used for the search.

#### Scenario: Result reports label state

- **WHEN** an optimization completes
- **THEN** the result includes `labelAsOf`, labeled rows, unknown rows, and coverage

#### Scenario: Changing the date changes the population

- **WHEN** the same request uses an earlier label date
- **THEN** fewer rows are labeled and the reported coverage is lower
