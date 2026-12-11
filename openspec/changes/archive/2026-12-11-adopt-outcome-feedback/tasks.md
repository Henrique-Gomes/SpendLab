# Tasks

## 1. Outcome model, label view, and risk-engine signal

- [x] 1.1 Add the `OutcomeEvent` model (transaction identity, source, outcome, risk type, observed time, amount) and its migration; verify the migration applies and the table accepts seed-sized batches.
- [x] 1.2 Implement deterministic outcome generation from the transaction risk process (chargeback/audit at +90 days, manager overrides on baseline-reviewed allow labels); verify tests cover risky, cleared-block, and allow rows and that regeneration is identical.
- [x] 1.3 Implement the pure `deriveLabels(rows, events, labelAsOf)` view (`riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`) with boundary tests for exactly 90 days, bad outcomes, overrides, and unknown rows.
- [x] 1.4 Expose `labelAsOf`, labeled rows, unknown rows, and coverage through dataset metadata, data summary, and health; verify full coverage at the default date and partial coverage at an earlier date.
- [x] 1.5 Add the risk-engine score fields (`riskScore`, `riskEngineVersion`, `riskScoreAsOf`) with a deterministic imperfect generator; verify the score is pinned at or before occurrence, does not perturb the seed PRNG, and never changes `riskOutcome`.
- [x] 1.6 Add calibration bands (matured rows, bad approvals, bad-approval rate per band) to the data summary; verify the score is imperfect and the primary metrics do not consult it.
- [x] 1.7 Document the label model, the risk-engine signal, and their assumptions (unflagged matured rows clean, un-overridden blocks assumed correct, ignored bias, score is not a label) in the project docs; verify the wording matches the spec.

## 2. Metrics and optimizer

- [x] 2.1 Switch `computeMetrics` to matured labels: bad approvals over matured allows, false rejections over matured rows, unknown excluded and reported; verify unit tests cover each denominator and preserve the decision-mix totals.
- [x] 2.2 Filter optimizer search and validation to matured rows and add `INSUFFICIENT_LABELED_DATA` (422) when the population or a split is too small; verify unit tests cover the filter and the error.
- [x] 2.3 Report `labelAsOf`, labeled rows, unknown rows, and coverage in the optimizer result metadata; verify the contract test reads them.
- [x] 2.4 Verify the default label date reproduces the documented numbers (57.9% review, 11.8% bad approvals, 6.1% deny, 20.4% candidate review, 5.8% candidate bad approvals) and that an earlier date reduces coverage and changes the thresholds; record the result in the change notes. Verified with a live seed: baseline 57.874% review / 11.800% bad approvals / 6.091% deny; optimizer 7 evals → 20.400% review / 5.784% bad approvals / 6.091% deny; earlier `labelAsOf` 2025-12-31 → 24,794 labeled / 5,216 unknown (82.62% coverage) and the optimizer searched only matured rows.
- [x] 2.5 Verify the risk score is never used as a label or knob: changing scores leaves labels, decisions, guardrails, and optimizer history unchanged; verify with unit tests and a knobs inventory test.

## 3. API and UI

- [x] 3.1 Rename payload fields across simulation, evaluation, and optimizer responses: `expectedAction` → `riskOutcome`, add `outcomeSource` and `labelMaturedAt`, keep `riskType`, and keep `riskScore` with `riskEngineVersion`/`riskScoreAsOf`; verify contract tests for each endpoint and type-check the client.
- [x] 3.2 Update the decision table, drawer, and dashboard story rows to show observed outcomes, sources, "unknown (matures on …)", and the risk-engine score; verify rendering for bad, clean, and unknown rows.
- [x] 3.3 Show `labelAsOf`, labeled rows, unknown rows, and coverage on the data screen and dashboard; verify full and partial coverage states render without treating unknown as clean.
- [x] 3.4 Show risk-score calibration bands and the engine version on the dashboard/data screen, labeled as an estimate; verify the screen does not present the score as ground truth.
- [x] 3.5 Update README/UI documentation for the label vocabulary, score provenance, and coverage/calibration behavior; verify the documented fields match the response types.

## 4. Dataset cleanup and compatibility

- [x] 4.1 Remove the stored `expectedAction` ground truth and the old label columns after all consumers use the label view; keep `riskScore` with provenance; reseed and verify the ledger fingerprint and counts are unchanged.
- [x] 4.2 Confirm the evaluator and policy context contain no outcome fields and, in this build, no risk-score fields; verify the label-isolation and score-isolation tests pass.
- [x] 4.3 Update `docs/decisions.md`, backlog entries, and the `openspec/config.yaml` label context for the label model, the 90-day window, the ignored-bias assumption, and the report-only risk engine; verify links and wording.

## 5. Verification

- [x] 5.1 Run `npm run verify` and the golden path; verify lint, unit tests, build, and e2e pass with the default label date.
- [x] 5.2 Run the golden path with an earlier `labelAsOf`; verify unknown rows and coverage are reported and the optimizer either uses the matured subset or returns 422 as specified.
- [x] 5.3 Verify score isolation end to end: changing scores does not change decisions, labels, metrics, guardrails, or optimizer results, and calibration reflects the changed score distribution only.
- [x] 5.4 Run `openspec validate --all`; verify the change and the existing specs pass.

## Workflow follow-up

- Apply this change first; `split-ledger-and-simopt` is parked. When the split is applied later, rebase its spend-dataset feature-row delta and seed/consumer work onto this change's outcome label model.
- Archive this change with `openspec-archive-change` after review and a green verification run; verify the archived specs are the new baseline.
