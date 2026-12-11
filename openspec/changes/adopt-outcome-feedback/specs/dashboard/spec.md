# Spec Delta

## MODIFIED Requirements

### Requirement: Dashboard shows story rows

The dashboard SHALL show up to seven story transactions ordered by occurrence time descending. Each row SHALL show date, employee, merchant, category, amount, observed outcome (`riskOutcome` and `outcomeSource`), the risk-engine score, and label maturity status.

#### Scenario: Story rows are present

- **WHEN** the seeded dataset is active
- **THEN** the story table shows at least one row from the seeded story set with its observed outcome and risk score

#### Scenario: Story rows are capped

- **WHEN** more than seven story rows exist
- **THEN** the dashboard shows at most seven

## ADDED Requirements

### Requirement: Dashboard shows label coverage

The dashboard and data screen SHALL show `labelAsOf`, labeled rows, unknown rows, and coverage. When coverage is below 100 percent, the screen SHALL identify the dataset as partially labeled and SHALL NOT present unknown rows as clean or bad.

#### Scenario: Full coverage is shown

- **WHEN** the label date matures every seeded transaction
- **THEN** the dashboard reports 100 percent coverage

#### Scenario: Partial coverage is visible

- **WHEN** the label date leaves some rows unknown
- **THEN** the dashboard shows the labeled, unknown, and coverage values and marks the dataset as partially labeled

### Requirement: Dashboard shows risk-score calibration

The dashboard and data screen SHALL show risk-score calibration bands for matured rows: row count, bad approvals, and bad-approval rate per band, together with the `riskEngineVersion`. The score SHALL be presented as an imperfect decision-time estimate, not as ground truth or a primary metric.

#### Scenario: Calibration is visible

- **WHEN** an operator opens the dashboard or data screen
- **THEN** it shows the calibration bands and the engine version

#### Scenario: Score is not presented as truth

- **WHEN** the calibration is rendered
- **THEN** the screen labels the score as an estimate and keeps review, bad-approval, and false-rejection metrics based on outcome labels
