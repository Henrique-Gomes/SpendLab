# dashboard Specification

## Purpose

Shows the sandbox's baseline KPIs, active policy, dataset status, story rows, and navigation so an operator can understand the starting point before simulating.

## Requirements

### Requirement: Dashboard shows baseline KPIs

The dashboard SHALL show the active policy's baseline review rate, bad approvals, review cost, and spend coverage, together with the review and denial counts. These values SHALL come from the active version's stored metrics and the live dataset, not from a run record.

#### Scenario: Seeded dashboard shows the baseline

- **WHEN** an operator opens the dashboard after seeding
- **THEN** the KPI cards show the active policy's baseline metrics

#### Scenario: No run is required

- **WHEN** the dashboard loads without any simulation or optimization result
- **THEN** the KPI cards still render from stored policy metrics

### Requirement: Dashboard identifies the active policy

The dashboard SHALL show the stable policy name, the active version's version name and description, the version number, status, and configuration hash, along with the four limit values and the near-cap band. The stable policy name SHALL come from the policy; the version name/description SHALL come from the active version. It SHALL provide links to open the policy and run a simulation.

#### Scenario: Active version is visible

- **WHEN** the dashboard loads
- **THEN** the stable policy name, the active version's version name/description, version, status, and hash are visible

#### Scenario: Limits are visible

- **WHEN** the dashboard loads
- **THEN** the per-transaction, employee-monthly, department-monthly, and near-cap values are shown

#### Scenario: Version metadata follows activation

- **WHEN** a different version becomes active
- **THEN** the dashboard displays that version's version name/description while the stable policy name is unchanged

### Requirement: Dashboard shows the decision mix

The dashboard SHALL show the active policy's allow, review, and deny counts and rates as a decision-mix visualization over the dataset.

#### Scenario: Decision mix matches the metrics

- **WHEN** the dashboard loads
- **THEN** the allow, review, and deny counts match the active version's stored metrics

#### Scenario: Review-heavy baseline is apparent

- **WHEN** the seeded baseline is active
- **THEN** the decision mix shows review as the dominant outcome

### Requirement: Dashboard shows dataset status

The dashboard SHALL show the ledger transaction, employee, and merchant counts, the analytics feature-row count, the dataset window, feature version, fingerprint, and ingest lag. The dataset block SHALL make clear that the feature table is live and derived rather than a snapshot.

#### Scenario: Dataset block matches the seed

- **WHEN** the dashboard loads after seeding and draining
- **THEN** the ledger counts, analytics feature-row count, and fingerprint match the seeded dataset

#### Scenario: Live-table status is visible

- **WHEN** the operator reads the dataset block
- **THEN** it names the feature version and feature-row count

#### Scenario: Pipeline state is visible

- **WHEN** events remain queued
- **THEN** the dataset block reports the ingest lag

### Requirement: Dashboard shows story rows

The dashboard SHALL show up to seven story transactions ordered by occurrence time descending. Each row SHALL show date, employee, merchant, category, amount, observed outcome (`riskOutcome` and `outcomeSource`), the risk-engine score, and label maturity status.

#### Scenario: Story rows are present

- **WHEN** the seeded dataset is active
- **THEN** the story table shows at least one row from the seeded story set with its observed outcome and risk score

#### Scenario: Story rows are capped

- **WHEN** more than seven story rows exist
- **THEN** the dashboard shows at most seven

### Requirement: Missing seed has an empty state

When the dataset metadata or active policy is missing, the dashboard SHALL render an empty state explaining that the dataset is not seeded and SHALL link to the data setup screen. It SHALL NOT crash or show fabricated metrics.

#### Scenario: Empty state appears

- **WHEN** the dashboard loads without dataset metadata
- **THEN** it shows the not-seeded empty state and a link to the data screen

#### Scenario: No fabricated numbers

- **WHEN** the dataset is missing
- **THEN** the dashboard does not display KPI values

### Requirement: Navigation exposes the product areas

The application navigation SHALL offer Dashboard, Policies, Simulator, Optimizer, and Data. The selected area SHALL be identifiable, and each link SHALL open the corresponding screen.

#### Scenario: All areas are reachable

- **WHEN** an operator uses the navigation
- **THEN** each of the five product areas opens

#### Scenario: Current area is identifiable

- **WHEN** an operator is on a screen
- **THEN** the navigation marks that area as active

### Requirement: Decision vocabulary is fixed

The primary UI SHALL use exactly Approve, Review, and Deny for decision outcomes. It SHALL NOT show raw policy JSON, confidence scores, or unexplained aggregate numbers in place of these labels.

#### Scenario: Decisions use the fixed vocabulary

- **WHEN** a decision appears in the dashboard, simulator, or optimizer
- **THEN** its action is rendered as Approve, Review, or Deny

#### Scenario: No raw JSON is primary UI

- **WHEN** an operator views a decision summary
- **THEN** the summary is not a raw JSON payload

### Requirement: Data screen shows feature metadata and reset

The data screen SHALL show ledger transaction, spend, employee, and merchant counts; analytics feature-row count; policy-version count; feature version, seed, last transaction date, fingerprint, seeded date; pipeline state with processed events and lag; and a reset action that warns drafts will be lost and resets both services. Dataset lifecycle behavior SHALL follow the dataset capability.

#### Scenario: Data screen matches the seed

- **WHEN** an operator opens the data screen after seeding and draining
- **THEN** the counts, feature metadata, and pipeline state match the seeded dataset with zero lag

#### Scenario: Reset warning is visible

- **WHEN** the operator views the reset action
- **THEN** the screen states that drafts will be lost

#### Scenario: Pipeline lag is shown

- **WHEN** ingestion is behind
- **THEN** the data screen shows the ledger totals, processed events, and lag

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
