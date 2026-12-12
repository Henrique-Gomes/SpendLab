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

The dashboard SHALL show up to seven story transactions ordered by occurrence time descending, with date, employee, merchant, category, amount, derived outcome (`riskOutcome` and `outcomeSource`), the report-only risk-engine score, and label maturity status. The outcome fields SHALL come from the read-time outcome join.

#### Scenario: Story rows are present

- **WHEN** the seeded dataset is active
- **THEN** the story table shows at least one row with its derived outcome and risk score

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

The data screen SHALL show ledger transaction, spend, employee, and merchant counts; analytics feature-row count; outcome-row count; policy-version count; feature version, seed, last transaction date, fingerprint, seeded date; transaction/outcome watermark, processed counts, and lag; and a reset action that warns drafts will be lost. Dataset lifecycle behavior SHALL follow the dataset capability.

#### Scenario: Data screen matches the seed

- **WHEN** an operator opens the data screen after seeding and draining
- **THEN** the counts, metadata, both lags, and label coverage match the seeded dataset

#### Scenario: Reset warning is visible

- **WHEN** the operator views the reset action
- **THEN** the screen states that drafts will be lost

#### Scenario: Pipeline lag is shown

- **WHEN** transaction or outcome ingestion is behind
- **THEN** the data screen shows the relevant ledger/analytics totals and lag

### Requirement: Dashboard shows label coverage

The dashboard and data screen SHALL show `labelAsOf`, labeled rows, unknown rows, and coverage derived from the outcome replica. They SHALL also show the outcome watermark/lag. When coverage is below 100 percent, the screen SHALL identify the dataset as partially labeled and SHALL NOT present unknown rows as clean or bad.

#### Scenario: Full coverage is shown

- **WHEN** the label date matures every seeded transaction
- **THEN** the dashboard reports 100 percent coverage

#### Scenario: Partial coverage is visible

- **WHEN** the label date leaves some rows unknown
- **THEN** the dashboard shows the labeled, unknown, and coverage values and marks the dataset as partially labeled

#### Scenario: Outcome lag is visible

- **WHEN** outcome events remain unconsumed
- **THEN** the dashboard shows the outcome watermark and lag

### Requirement: Dashboard shows risk-score calibration

The dashboard and data screen SHALL show risk-score calibration bands for matured rows: row count, bad approvals, and bad-approval rate per band, together with the `riskEngineVersion`. The score SHALL be presented as an imperfect decision-time estimate, not as ground truth or a primary metric.

#### Scenario: Calibration is visible

- **WHEN** an operator opens the dashboard or data screen
- **THEN** it shows the calibration bands and the engine version

#### Scenario: Score is not presented as truth

- **WHEN** the calibration is rendered
- **THEN** the screen labels the score as an estimate and keeps review, bad-approval, and false-rejection metrics based on outcome labels

### Requirement: Data screen exposes a manual transaction builder

The data screen SHALL offer a transaction builder that selects a seeded employee and merchant, accepts an amount, currency, occurrence time, description, and story flag, generates a transaction id, and submits exactly one transaction through the existing ledger ingest endpoint via the web proxy.

#### Scenario: A transaction can be submitted

- **WHEN** the operator fills the form and submits
- **THEN** one transaction is posted to the ledger and the accepted/rejected response is shown

#### Scenario: Invalid input is rejected

- **WHEN** the form is incomplete or the ledger rejects the payload
- **THEN** the builder shows the validation/ingest error and no transaction is claimed as created

### Requirement: The builder is intake-only

The builder SHALL NOT evaluate a policy, persist a transaction in the web app, or change the ledger's intake rules; it only calls the ledger endpoint.

#### Scenario: No policy is evaluated

- **WHEN** a manual transaction is created
- **THEN** no policy decision is computed or stored; the transaction is only ingested

#### Scenario: No web-side transaction is persisted

- **WHEN** the form is submitted
- **THEN** the transaction exists only in the ledger/analytics stores, not in a web-side record

### Requirement: Manual transaction feedback explains the queue result

The builder SHALL distinguish the ledger's accepted response from the consumer's eventual feature row. It SHALL link to the data pipeline and SHALL state that an accepted transaction is queued fire-and-forget and may briefly show lag. A reset removes the manual transaction and its analytics row.

#### Scenario: The queue is observable

- **WHEN** the transaction is accepted
- **THEN** the builder/data screen shows the pipeline counts and lag, which update as the consumer processes the event

#### Scenario: Accepted but not yet consumed

- **WHEN** the ledger accepts the transaction but the consumer has not applied it
- **THEN** the builder reports the accepted count and visible lag rather than claiming the feature row exists

#### Scenario: Consumed

- **WHEN** the consumer processes the event
- **THEN** the data pipeline shows the new feature row and the reduced lag

#### Scenario: Reset cleans up

- **WHEN** the sandbox is reset
- **THEN** the manual transaction and its feature row are gone

### Requirement: Data screen exposes outcome feedback

The data screen SHALL provide an outcome-feedback panel with a transaction id, source, outcome, risk type, and observed time. It SHALL submit to `POST /transactions/:id/outcomes` via the `/ledger` proxy and show the accepted response, the outcome watermark/lag, and the updated label coverage. It SHALL NOT evaluate a policy, update a feature row, or present the label as changed before the outcome replica contains the outcome.

#### Scenario: An outcome can be recorded

- **WHEN** the operator submits a valid transaction/source/outcome/risk-type/observed-at
- **THEN** the ledger accepts the observation and the panel shows the accepted result

#### Scenario: Replica lag is visible

- **WHEN** the source accepts the outcome before the replica catches up
- **THEN** the panel shows the outcome lag and does not claim the label has changed

#### Scenario: Invalid feedback is rejected

- **WHEN** the transaction is unknown or the source/outcome/risk type is invalid
- **THEN** the panel shows the error and records nothing

#### Scenario: No policy is evaluated

- **WHEN** an outcome is recorded from the data screen
- **THEN** no policy decision is computed or stored
