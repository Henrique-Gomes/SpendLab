# Proposal

## Why

The dataset's `expectedAction`, `riskType`, and `riskScore` fields are a synthetic oracle invented at seed time. Real systems never observe the counterfactual "what the policy should have done"; they observe delayed, incomplete outcomes — chargebacks, audit findings, manager overrides — and must reason about when a label has matured and how much of the dataset is actually labeled. The current fixture hides both properties and conflates intrinsic risk with policy compliance, so "bad approval" and "false rejection" are defined against an unobservable field.

## What Changes

- **BREAKING** Replace the seed-time oracle fields with deterministic outcome events per transaction: chargebacks or audit findings for risky transactions and manager overrides for cleared blocks, recorded with an observation delay. Labels are derived from events as of a label date instead of stored as ground truth.
- **BREAKING** Add a 90-day maturation window. Rows younger than the window are `unknown` and excluded from label-dependent rates; `labelAsOf`, coverage, and unknown counts are reported.
- **BREAKING** Redefine label-dependent metrics: bad approvals count only matured allows; false rejections count matured, clean-labeled reviews and denials; unknown rows are excluded from those rates and surfaced separately.
- **BREAKING** The optimizer consumes only matured labeled rows; its dataset metadata reports `labelAsOf`, labeled rows, unknown rows, and coverage; insufficient labeled data returns 422.
- **BREAKING** API and UI rename `expectedAction` to `riskOutcome` (`bad`/`clean`/`unknown`), add `outcomeSource` and `labelMaturedAt`, and keep `riskScore` as a report-only decision-time input with `riskEngineVersion` and `riskScoreAsOf`. The decision drawer, story rows, and data screen show the observed outcome, the risk-engine score, and coverage.
- Keep the risk-engine score distinct from labels: it is a deterministic, imperfect decision-time estimate produced by a simulated engine from signals the policy system does not see. It SHALL NOT define `riskOutcome`, enter `PolicyContext`, or affect decisions; no policy rule or optimizer knob references it. Calibration by score band is reported for diagnosis.
- Document the simplifying assumptions: unflagged matured allows are clean; blocks without overrides are assumed correctly blocked; missing labels are treated as independent of the policy (bias ignored by design); the risk score is an imperfect estimate, not a label; there is no ML runtime or external call.
- Preserve the demo distribution: the default label date is 2026-02-28 (dataset end plus 90 days), where the derived labels reproduce the current distribution and documented numbers remain comparable. An earlier label date demonstrates `unknown` and coverage behavior in tests.
- The evaluator remains label-blind: outcome fields never enter `PolicyContext`, and the risk-engine score is not read because no policy rule references it.

## Capabilities

### New Capabilities

- `outcome-feedback`: deterministic outcome events, the 90-day maturation window, the as-of label view and its documented assumptions, coverage reporting, the boundary between decision-time risk-engine scores and post-hoc outcome labels, and the rules by which metrics and the optimizer consume matured labels.

### Modified Capabilities

- `spend-dataset`: feature rows no longer carry oracle ground truth; they carry derived, as-of outcome label fields plus the risk-engine score and its provenance, and the label-isolation requirement is restated in outcome terms.
- `policy-evaluation`: the evaluator is prohibited from reading outcome label fields and, in this build, the risk-engine score.
- `policy-simulation`: risk metrics are defined over matured labels with coverage and unknown reporting; compact decisions expose `riskOutcome`, `outcomeSource`, `labelMaturedAt`, and the risk-engine score fields instead of `expectedAction`.
- `policy-optimization`: guardrails and feasibility use matured labeled rows; the search filters to them and reports label metadata; insufficient labeled data is a 422; the risk score is not a search knob.
- `dashboard`: story rows show observed outcomes and the risk-engine score; the dashboard/data screen reports label coverage, unknowns, and score calibration.

## Impact

- Seed and outcome generation (`src/lib/seed.ts`), a new outcome-event store, label derivation, `src/lib/domain/metrics.ts`, `src/lib/optimizer/search.ts`, `src/lib/sim/simulate.ts`, `src/lib/ui-types.ts`, the dashboard page, and the decision table/drawer.
- API payloads: simulation compact decisions, evaluation detail, data summary, and optimizer results change label field names and add label metadata; `riskScore` is retained but its meaning changes from a synthetic label component to a decision-time engine estimate — a breaking semantic change for clients.
- Tests: new outcome-generation, maturation, coverage, calibration, and metric-denominator tests; existing metrics and optimizer tests are updated to label views; tests assert the score never defines labels or decisions and that default as-of numbers are unchanged.
- Documentation: OpenSpec specs, README, `docs/decisions.md`, and the demo notes describe the label model, the risk-engine signal, and its assumptions.
- Sequencing: compatible with both topologies. When `split-ledger-and-simopt` is applied, outcome events live in the simopt control store and labels are derived while loading ClickHouse feature rows; otherwise they live in the single database. The deltas are written to stay compatible with the split's deltas.
