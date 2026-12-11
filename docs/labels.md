# Labels, outcomes, and the risk-engine score

Non-spec context. `openspec/specs/` and `openspec/changes/adopt-outcome-feedback/` are the behavior contract.

## Outcome events

Labels are not stored as ground truth. The seed writes append-only `OutcomeEvent` rows
(`transactionId`, `source`, `outcome`, `riskType`, `observedAt`, `amountCents`) derived from the
transaction risk process:

| Source | Emitted for | Outcome | Observed at |
| --- | --- | --- | --- |
| `chargeback` | review-risk transaction | `bad` | `occurredAt + 90 days` |
| `audit_finding` | deny-risk transaction | `bad` | `occurredAt + 90 days` |
| `manager_override` | allow-risk transaction the baseline reviews or denies | `clean` | `occurredAt + 1 day` |

Generation is deterministic: no wall clock, no randomness, same seed → identical events.

## Maturity window and label date

`labelMaturedAt = occurredAt + 90 days`. A label is derived as of `labelAsOf`; the default is
`2026-02-28T23:59:59.999Z` (dataset end `2025-11-30` plus the window), where every seeded row is
matured. An earlier date leaves recent rows unlabeled.

## Label rules

- `bad` — a bad outcome was observed at or before `labelAsOf`.
- `clean` — the 90-day window elapsed with no bad outcome (`manager_override` or `assumed_clean`).
- `unknown` — the window is still open (`pending`); excluded from label-dependent rates and reported
  as coverage (labeled rows / total rows).

Each label also carries `riskType`, `outcomeSource`, and `labelMaturedAt`.

## The score is not a label

`PolicyFeatureRow.riskScore` (0–100) is a decision-time estimate from a simulated external risk
engine (`risk-engine-sim@1`). It blends the transaction risk heuristic with an id-derived latent
signal, so it is correlated with outcomes but imperfect by construction. `riskScoreAsOf` is pinned
at the transaction time (no future leakage) and `riskEngineVersion` names the generator.

- The score never defines `riskOutcome`; labels come only from outcome events.
- The score is report-only in this build: it is not in `PolicyContext`, no policy rule or optimizer
  knob references it, and changing it does not change a decision.
- Calibration by score band (`0-19`, `20-39`, `40-59`, `60-79`, `80-100`) reports matured rows,
  allowed decisions, bad approvals, and the bad-approval rate per band. It is diagnostic only and
  does not feed the primary metrics.

## API and UI vocabulary

- Responses use `riskOutcome` (`bad` / `clean` / `unknown`), `outcomeSource`, `labelMaturedAt`,
  `riskType`, and the score provenance `riskScore` / `riskEngineVersion` / `riskScoreAsOf`.
  `expectedAction` is gone from simulation, evaluation, and optimizer payloads.
- Simulation and optimizer responses report `labelAsOf`, labeled rows, unknown rows, and coverage;
  the data summary and health endpoint add the calibration bands.
- The UI says "Observed outcome" for the label and "Unknown (matures on …)" while the window is
  open, and labels the score as an estimate — never as ground truth.

## Assumptions

- A matured transaction with no bad outcome is treated as clean (unflagged means clean).
- A block (review or deny) with no manager override is assumed to have been correct.
- Missing outcomes are treated as independent of the policy: selection bias from reviewed rows is
  ignored by design, and coverage is reported instead of corrected.
- Both outcomes and scores are synthetic; there is no ML runtime, external call, or chargeback feed.

## Code

| Path | Contents |
| --- | --- |
| `src/lib/domain/labels.ts` | Maturity window, default label date, `deriveLabels`, label summaries |
| `src/lib/domain/outcomes.ts` | Deterministic outcome-event generation |
| `src/lib/domain/calibration.ts` | Score bands and per-band calibration |
| `src/lib/risk-engine.ts` | `RISK_ENGINE_VERSION`, deterministic imperfect score |
| `src/lib/seed.ts` | Writes events, engine score provenance, and calibration metadata |
| `src/lib/dataset.ts` | Dataset metadata: coverage, `riskEngineVersion`, `calibration` |
