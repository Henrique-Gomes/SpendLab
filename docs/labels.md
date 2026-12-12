# Labels, outcomes, and the risk-engine score

Non-spec context. `openspec/specs/` and `openspec/changes/transaction-outcomes/` are the behavior
contract.

## Observations, not label columns

Labels are not stored as ground truth, and no feature row carries a label column. An outcome is an
**append-only observation** about a transaction:

- `db-ledger.transaction_outcomes` is the authoritative source: `id`, `transactionId`, `source`,
  `outcome`, `riskType`, `observedAt`, optional `amountCents`, `createdAt`.
- `clickhouse.transaction_outcomes` is the derived replica, appended by the `OutcomeObserved` v1
  consumer and read with `FINAL`. It can lag; `outcomeLag` reports that.
- `POST /transactions/:id/outcomes` is the only write path (the UI's data-screen panel and the
  simulator drawer's **Record outcome** action post through it). Nothing edits or deletes an
  observation, and recording one never rewrites a feature row.

The deterministic seed writes 20,472 observations through the same feedback path:

| Source | Emitted for | Outcome | Observed at |
| --- | --- | --- | --- |
| `chargeback` | review-risk transaction | `bad` | `occurredAt + 90 days` |
| `audit_finding` | deny-risk transaction | `bad` | `occurredAt + 90 days` |
| `manager_override` | allow-risk transaction the baseline reviews or denies | `clean` | `occurredAt + 1 day` |

That is 3,440 chargebacks, 1,960 audit findings, and 15,072 manager overrides. Generation is
deterministic: no wall clock, no randomness, same seed → identical rows and events.

## Derived labels

A label is derived **at read time** from the transaction's observations in the replica plus its own
`occurredAt`, at the requested label date (`deriveLabels` in `packages/domain/src/labels.ts`):

1. **As-of** — an observation counts only when `observedAt <= labelAsOf`.
2. **Most severe** — a `bad` observation decides the row over any `clean` one.
3. **Latest of the deciding severity** — the newest observation of that severity names the
   `outcomeSource` and `riskType`.

## Maturity window and label date

`labelMaturedAt = occurredAt + 90 days`. A label is derived as of `labelAsOf`; the default is
`2026-02-28T23:59:59.999Z` (dataset end `2025-11-30` plus the window), where every seeded row is
matured and the distribution is 5,400 `bad` / 24,610 `clean` at 100% coverage. An earlier date leaves
recent rows unlabeled.

## Label rules

- `bad` — a bad outcome was observed at or before `labelAsOf` (even while the row is inside its
  maturity window: the observation is evidence, not a prediction).
- `clean` — the 90-day window elapsed with no bad outcome (`manager_override` or `assumed_clean`).
- `unknown` — the window is still open and no bad observation exists (`pending`); excluded from
  label-dependent rates and reported as coverage (labeled rows / total rows).

Each label also carries `riskType`, `outcomeSource`, and `labelMaturedAt`. A transaction with no
observation is `unknown`/`pending` — that is the state a manual transaction starts in, and it is never
counted as clean or bad.

## The score is not a label

`PolicyFeatureRow.riskScore` (0–100) is a decision-time estimate from a simulated external risk
engine (`risk-engine-sim@1`). It blends the transaction risk heuristic with an id-derived latent
signal, so it is correlated with outcomes but imperfect by construction. `riskScoreAsOf` is pinned
at the transaction time (no future leakage) and `riskEngineVersion` names the generator; it stays on
the feature row as a report-only column.

- The score never defines `riskOutcome`; labels come only from outcome observations.
- The score is report-only in this build: it is not in `PolicyContext`, no policy rule or optimizer
  knob references it, and changing it does not change a decision.
- Calibration by score band (`0-19`, `20-39`, `40-59`, `60-79`, `80-100`) reports matured rows,
  allowed decisions, bad approvals, and the bad-approval rate per band. It is diagnostic only and
  does not feed the primary metrics.

## API and UI vocabulary

- Responses use the derived `riskOutcome` (`bad` / `clean` / `unknown`), `outcomeSource`,
  `labelMaturedAt`, `riskType`, and the score provenance `riskScore` / `riskEngineVersion` /
  `riskScoreAsOf`. `expectedAction` is gone from simulation, evaluation, and optimizer payloads.
- Simulation and optimizer responses report `labelAsOf`, labeled rows, unknown rows, and coverage,
  plus both watermarks (`ingest`, `outcomeIngest`) and both lags (`lag`, `outcomeLag`); the data
  summary and health endpoint report the same metadata.
- The feedback endpoint answers `201` with the committed observation, `400 INVALID_OUTCOME` for an
  invalid payload (the derived states `assumed_clean`/`pending` are not observations), and `404
  TRANSACTION_NOT_FOUND` for an unknown id. Nothing is stored on a rejection.
- The UI says "Observed outcome" for the label and "Unknown (matures on …)" while the window is
  open, labels the score as an estimate — never as ground truth — and keeps *source accepted* and
  *replica applied* apart in the feedback panel.

## Assumptions

- A matured transaction with no bad outcome is treated as clean (unflagged means clean).
- A block (review or deny) with no manager override is assumed to have been correct.
- Missing outcomes are treated as independent of the policy: selection bias from reviewed rows is
  ignored by design, and coverage is reported instead of corrected.
- Both outcomes and scores are synthetic; there is no ML runtime, external call, or chargeback feed.

## Code

| Path | Contents |
| --- | --- |
| `packages/domain/src/labels.ts` | Maturity window, default label date, `deriveLabels`, label summaries |
| `packages/domain/src/outcomes.ts` | Deterministic outcome generation and the observation vocabulary |
| `packages/domain/src/calibration.ts` | Score bands and per-band calibration |
| `packages/domain/src/risk-engine.ts` | `RISK_ENGINE_VERSION`, deterministic imperfect score |
| `prisma/ledger/schema.prisma` | `TransactionOutcome` (`transaction_outcomes`), the authoritative source |
| `apps/ledger/src/outcomes/` | Feedback validation, the append-then-publish service, the route |
| `apps/ledger/src/seed/` | Deterministic transactions and observations, through the ingest/feedback paths |
| `apps/simopt/src/ingest/outcome-store.ts` | The `OutcomeObserved` consumer and the outcome watermark |
| `apps/simopt/src/sim/labels.ts` | The read-time join and label derivation the reads share |
| `apps/web/src/lib/outcome-feedback.ts`, `apps/web/src/components/outcome-feedback.tsx` | The shared feedback contract and the demo surfaces |
