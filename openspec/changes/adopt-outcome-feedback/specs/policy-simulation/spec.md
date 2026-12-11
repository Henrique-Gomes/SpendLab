# Spec Delta

## MODIFIED Requirements

### Requirement: Risk metrics are returned

The response SHALL report bad approvals, bad-approval amount, and bad-approval rate, where a bad approval is a matured bad-labeled transaction that was allowed and the rate divides by matured allows. It SHALL report false rejections and false-rejection rate, where a false rejection is a matured clean-labeled transaction that was reviewed or denied and the rate divides by matured rows. It SHALL report `labelAsOf`, labeled rows, unknown rows, and coverage.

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

The response SHALL include one compact decision per evaluated row with transaction, employee, department, and merchant identity; amount; action; review tier; reason; primary hit; matched-hit count; baseline action; changed flag; story flag; label fields (`riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`); and risk-engine score fields (`riskScore`, `riskEngineVersion`, `riskScoreAsOf`). The compact form SHALL be sufficient for the table without a second query per row.

#### Scenario: Table can render from the response

- **WHEN** the simulator UI receives a successful response
- **THEN** it can render the decision table from the compact decisions alone

#### Scenario: Comparison fields are present

- **WHEN** a baseline is supplied
- **THEN** each compact decision includes the baseline action and whether the action changed
