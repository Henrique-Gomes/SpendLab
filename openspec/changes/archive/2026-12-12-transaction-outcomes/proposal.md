# Proposal

## Why

Outcome labels currently live on `policy_feature_rows`. Recording a late outcome would mean rewriting ClickHouse rows, and there is no post-hoc feedback path: the only labels are those carried by the seed or the transaction event. Outcomes are transaction-level observations, not policy features, and ClickHouse is a poor fit for frequent row updates.

## What Changes

- Add `transaction_outcomes` as the **authoritative Postgres table in `db-ledger`** and as a **derived ClickHouse replica**. The source table is append-only and holds transaction id, source, outcome, risk type, observed time, optional amount, and provenance. The replica is append-only and read with `FINAL`/dedupe.
- Add the feedback path: `POST /transactions/:id/outcomes` on the ledger, persisted in Postgres, then published as an `OutcomeObserved` v1 event; the simopt consumer appends the outcome to the ClickHouse replica and reports outcome watermark/lag.
- Remove **all derived label columns** from `policy_feature_rows` (`risk_outcome`, `outcome_source`, `label_matured_at`, `risk_type`) and from the ledger transaction. Keep the report-only risk-engine fields (`risk_score`, `risk_engine_version`, `risk_score_as_of`).
- Stop carrying outcome labels in `TransactionCreated`; outcomes use `OutcomeObserved`. The feature pipeline and reference feature rows become feature-only.
- Derive labels when reading: join feature rows with outcomes, apply `labelAsOf` and the 90-day maturity rule, and produce `bad`/`clean`/`unknown` plus source, risk type, and maturity. Metrics, coverage, simulation, evaluation, optimization, dashboard, and summaries consume the derived labels; the evaluator remains label-blind.
- Add a demo UI: an outcome-feedback panel on the Data screen and a **Record outcome** action in the simulator decision drawer. The operator picks/enters a transaction, chooses source/outcome/risk type/observed time, submits through the ledger proxy, and sees the accepted response, outcome replica lag, and updated label/coverage after the replica catches up. The UI never evaluates a policy or updates a feature row.
- Seed outcomes into the source table and publish their events; reset truncates both the source and replica. The dataset is still live and cutoff-based; no snapshots or dataset versions.
- **BREAKING** the feature-row/read contract no longer carries outcome labels; the new tables and event are additive at the database level but the derived label view replaces the stored columns.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `outcome-feedback`: authoritative outcomes, analytics replica, read-time derivation, feedback path.
- `ledger-ingestion`: outcome table/endpoint/event, no outcome labels in `TransactionCreated`, outcome watermark/lag, seed/reset.
- `clickhouse-analytics`: outcome replica, feature rows without labels, `FINAL` joins, outcome watermark/lag, parity/reset/rebuild.
- `spend-dataset`: feature-only rows, outcomes table, derived labels, seed/reset, data summary, manual transactions.
- `policy-simulation`, `policy-optimization`, `dashboard`, `platform-operations`: derived labels/outcome state in reads, health, reset, and the golden path.

## Impact

- Ledger schema/migration: `TransactionOutcome` and removal of transaction label columns; outcome endpoint; `OutcomeObserved` v1.
- Simopt: outcome replica DDL/consumer, feature-row column removal, label join/derivation, outcome watermark/lag, reset/parity, health/summary.
- Web: labels/coverage/outcome lag from the service responses; no policy/evaluator changes.
- Tests and e2e: feedback → source → event → replica → derived labels; seed outcome parity; reset; demo metrics; source/replica lag.
- Docs/architecture updates; no snapshots, retries, outbox, or policy-level outcomes.

## Non-Goals

- No dataset snapshots or per-run dataset versions.
- No retry/outbox/DLQ for outcome events; the Postgres source is durable, while the replica is lossy/lagging like the transaction pipeline.
- No outcome labels in `PolicyContext`, the evaluator, or the policy config.
- No bulk outcome import, outcome editing/deletion, or outcome queue retry.
- No per-policy outcome variant: the observation is transaction-level.
