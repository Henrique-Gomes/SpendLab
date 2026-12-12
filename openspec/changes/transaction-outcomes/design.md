# Design

## Context

`policy_feature_rows` currently carries `riskOutcome`, `outcomeSource`, `labelMaturedAt`, and `riskType` from the seed or the transaction event. The ClickHouse table is `ReplacingMergeTree`; outcome updates would require appending a full replacement row. There is no `transaction_outcomes` table or outcome API. The ledger owns transactions/master data; simopt owns policy/control and ClickHouse analytics. The split's `TransactionCreated` v1 includes outcome labels. The evaluator never reads labels; metrics/optimizer use matured labels.

## Goals / Non-Goals

**Goals:**

- Make outcomes append-only transaction observations with a durable source of truth.
- Keep feature rows feature-only; derive the label view at read time.
- Make feedback frequent-safe: a Postgres append, not a ClickHouse row rewrite.
- Keep labels as-of/maturity/coverage semantics and the evaluator label-blind.
- Keep the current 30k demo numbers and the live, cutoff-based dataset contract.
- Let an operator demo feedback from the Data screen and the simulator decision drawer.

**Non-Goals:**

- No dataset snapshots, dataset versions, or run records.
- No retries/outbox/DLQ for outcome events; the source is durable, the replica is derived/lossy.
- No per-policy outcome table; an outcome belongs to a transaction.
- No policy changes; no bulk outcome import, editing, or deletion.

## Decisions

### Postgres source of truth, ClickHouse replica

`transaction_outcomes` lives in `db-ledger` as the authoritative append-only table. A matching `transaction_outcomes` table in ClickHouse is a derived read model populated by the `OutcomeObserved` consumer. The ledger owns the transaction/outcome facts; simopt owns the analytics replica. The replica can lag or lose an event; the source remains durable and can rebuild/reconcile the replica. The read path uses the ClickHouse replica so simulations do not cross into the ledger on every request.

Alternatives: outcome table only in ClickHouse (loses transactional durability and makes the source derived); outcome table only in Postgres with an application join per request (more cross-service reads, but viable); updating feature rows in place (bad for ClickHouse and loses the as-of history).

### Append-only outcomes, derived labels

Each outcome is an immutable observation: `{ id, transactionId, source, outcome, riskType, observedAt, amountCents?, createdAt }`. `source` is `chargeback`, `audit_finding`, `manager_override`, etc.; `outcome` is the observed classification (`bad`/`clean`/pending). Multiple outcomes per transaction are allowed. The read joins the latest/relevant outcomes to the feature row and applies the label date and 90-day window:
- bad if a bad outcome is observed at or before `labelAsOf`;
- clean if the window elapsed with no bad outcome;
- unknown if the window is open;
- source/risk type/maturity are carried from the chosen outcome or the assumed-clean rule.

No label columns are stored on the feature row. The config/risk score remain unchanged; the evaluator never reads labels.

Alternatives: one label column updated in place (loses history and requires rewrites); one outcome row per transaction with update (loses append-only/source semantics); labels derived only at seed (no late feedback).

### Feedback endpoint and event

`POST /transactions/:id/outcomes` accepts `{ source, outcome, riskType, observedAt, amountCents? }`, validates the transaction and vocabulary, appends to the ledger `transaction_outcomes`, and publishes `OutcomeObserved` v1 fire-and-forget. 201 returns the outcome; unknown transaction 404; invalid payload 400. The endpoint is unauthenticated in the sandbox. The event consumer appends to the ClickHouse replica; duplicate outcome ids collapse. The source append succeeds even if the event publish fails (the event is the replica path, not the source).

Alternatives: write only ClickHouse from the API (loses the durable source); publish only an event and write the source in the consumer (the source could be lost); a batch-only feedback path (no operator feedback).

### Demo UI on the Data screen and simulator drawer

The Data screen gets an outcome-feedback panel with a transaction id input, source/outcome/risk-type selects, and an observed-at field; it posts to `/transactions/:id/outcomes` through the web `/ledger/*` rewrite and shows the accepted response, outcome watermark/lag, and label coverage. The simulator decision drawer gets a **Record outcome** action for its selected transaction, prefilled and using the same form; it preserves the current simulation result and directs the operator to re-run after the outcome replica catches up. Neither surface evaluates a policy, updates a feature row, or invents a label before the replica has the outcome. The UI may refresh the data summary; it does not introduce a polling endpoint or run record.

Alternatives: only a curl/API demo (hard to show); a modal on the policy page (wrong entity); editing labels directly in the table (bypasses the append-only source).

### Feature rows and `TransactionCreated` become label-free

`policy_feature_rows` drops `risk_outcome`, `outcome_source`, `label_matured_at`, and `risk_type`; it keeps feature inputs and the report-only risk-engine fields. `TransactionCreated` v1 drops outcome label fields; outcomes travel only in `OutcomeObserved`. The seed writes outcomes to the source and publishes their events; the feature pipeline no longer writes labels. The reference feature rows/parity become feature-only plus separate outcome rows.

Alternatives: keep labels on feature rows and add the table (duplicates and drift); keep labels in `TransactionCreated` (the write path remains denormalized).

### Read-time join and outcome lag

The simopt analytics reader loads feature rows and the outcome replica, joins by transaction id, and derives the label view for the requested `labelAsOf`. The result reports the outcome replica watermark/lag (and the existing transaction watermark/lag). If the replica lags, labels may be stale/unknown; the source remains authoritative. The outcome replica is `FINAL`-deduped. The label derivation is pure and shared by metrics/coverage/simulation/optimization/dashboard.

Alternatives: derive labels inside ClickHouse SQL (less testable and duplicates the domain rule); join the Postgres source per request (cross-service dependency); cache labels on rows (the problem we are removing).

## Risks / Trade-offs

- **Two-store consistency** → the Postgres source is authoritative; the ClickHouse replica is derived and can lag. Health/summary expose outcome lag; the source can rebuild it.
- **Read cost** → one join/aggregation per read over outcomes; 30k is trivial. At large scale, materialize the label view or a dictionary.
- **Outcome precedence** → multiple outcomes require a deterministic rule (latest/most severe, source precedence); tests must pin it.
- **Feature-row migration** → remove label columns from ClickHouse and the rollback Postgres analytics schema; reference rows/parity and the e2e must be updated. The seed baseline must produce the same derived labels.
- **Event loss** → outcome events are fire-and-forget; the source row survives, but the replica may need reconciliation. This matches the accepted ingestion loss semantics.
- **Label as-of and late outcomes** → an append-only log preserves as-of labels; the current snapshot-less dataset contract remains (feature/analytics state + cutoffs).

## Migration Plan

1. Add the ledger `transaction_outcomes` table/migration and endpoint/event; remove transaction label columns and outcome labels from `TransactionCreated`.
2. Add the ClickHouse outcome replica/DDL, consumer, outcome watermark/lag; remove label columns from the feature rows; update the reference rows/parity.
3. Seed outcomes into the source and replica; update reset/health/data summary; keep the demo label distribution.
4. Add the read join/label derivation and update simulation/evaluation/optimizer/dashboard/summary/compact decisions/coverage.
5. Add the Data-screen feedback panel and the simulator drawer action; verify the source row, replica lag, current label, and re-run.
6. Extend e2e: feedback for a manual transaction → source row → event → CH replica → derived label/coverage; verify outcome lag, reset, and the documented metrics. No snapshots.
