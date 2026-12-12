# Spec Delta

## MODIFIED Requirements

### Requirement: Result reports the full optimization contract

The response SHALL include baseline and candidate configurations with train, validation, and full metrics; the candidate hash; score; feasibility with review reductions and guardrail deltas; policy diffs; flips; history; warnings; budget; selected knob ids; thresholds; seed; algorithm version; and dataset metadata. The baseline score SHALL be 100, and the candidate score SHALL be the candidate full-dataset review rate divided by the baseline full-dataset review rate times 100.

#### Scenario: Result can be replayed

- **WHEN** a client inspects a successful result
- **THEN** it can identify the baseline, candidate config, dataset, watermark, seed, algorithm version, and budget

#### Scenario: Candidate score is normalized to the baseline

- **WHEN** the candidate has 20.4 percent review and the baseline has 57.9 percent
- **THEN** the candidate score is approximately 35.2

#### Scenario: Stale analytics is visible

- **WHEN** ingestion lags during an optimization
- **THEN** the result reports the watermark and lag used for the search

### Requirement: Optimization is deterministic under a fixed evaluation budget

For the same baseline, analytics rows, selected knobs, thresholds, and evaluation budget, the optimizer SHALL return the same candidate, diffs, flips, and history. The wall-clock budget MAY truncate the search, so identical results are guaranteed only when the evaluation budget is the binding limit.

#### Scenario: Repeat run is identical

- **WHEN** the same request is sent twice with the same evaluation budget against unchanged analytics rows
- **THEN** the candidate and history are identical

#### Scenario: Wall-clock truncation can vary

- **WHEN** the wall-clock budget is the binding limit
- **THEN** the result may differ because the search stopped at a different evaluation

#### Scenario: Changed analytics state is a different input

- **WHEN** ingestion has advanced between two optimizer runs
- **THEN** the results may differ and each response identifies its own watermark
