# Tasks

## 1. Ledger source and feedback

- [x] 1.1 Add `TransactionOutcome`/`transaction_outcomes` to the ledger schema and migration (id, transactionId FK, source, outcome, riskType, observedAt, amountCents?, createdAt; indexes). Remove the transaction label columns. Regenerate the ledger client.
- [x] 1.2 Add `POST /transactions/:id/outcomes` with validation, 201/400/404, and the append-only source write; publish `OutcomeObserved` v1 after commit, with publish failure accepted. Add tests.
- [x] 1.3 Remove outcome labels from `TransactionCreated` v1; update the event builder/seed and tests. Keep the report-only risk-engine fields.

## 2. ClickHouse replica

- [x] 2.1 Add `transaction_outcomes` to the ClickHouse DDL/bootstrap as an append-only `ReplacingMergeTree`/deduped table keyed by outcome id and transaction; document the `FINAL` read. Remove feature-row label columns from the DDL and mapper.
- [x] 2.2 Consume `OutcomeObserved` in simopt and append to the replica idempotently; record the outcome watermark/processed count; health/data summary expose outcome lag. Add tests for duplicate, invalid payload, unknown version, and lag.
- [x] 2.3 Update reset to truncate both feature rows and outcomes; rebuild/reconcile semantics from the Postgres source; update parity to compare feature-only rows and outcome rows.

> Phase 2 note: the read path temporarily returns `unknown` labels, so label-dependent metrics and the optimizer return zero/422 until phase 3. The live CH table is migrated (four label columns dropped, 30,010 rows preserved), the outcome replica is empty, and the API integration suite is expected red until phase 3 restores the derived labels.

## 3. Seed, reset, and derived labels

- [ ] 3.1 Update the deterministic seed to write transaction outcomes to the ledger source and publish one event per outcome; keep the reference bad/clean distribution and labels as-of. Add parity tests.
- [ ] 3.2 Remove labels from the feature-row reference/parity; add a shared read-time label derivation from outcomes (`labelAsOf`, 90-day maturity, source/risk type/maturity) and use it in metrics/coverage.
- [ ] 3.3 Update simulation/evaluation/optimization/dashboard/data summary/compact decisions to consume the derived labels and outcome watermark/lag; keep the evaluator label-blind and the demo numbers.

## 4. Demo UI

- [ ] 4.1 Add the Data-screen outcome-feedback panel: transaction id, source/outcome/risk-type selects, observed-at, submit to `/ledger/transactions/:id/outcomes`; show accepted, outcome lag, and label coverage. Add helper/render tests.
- [ ] 4.2 Add the **Record outcome** action to the simulator decision drawer: selected transaction prefilled, same form, accepted/lag feedback, current result preserved, and a re-run hint. Add render/interaction tests.
- [ ] 4.3 Verify the UI payloads/validation, the accepted-vs-replica distinction, no policy evaluation, and the outcome lag/coverage after refresh; document the demo flow.

## 5. E2E, docs, and verification

- [ ] 5.1 Extend the golden path: feedback on a manual transaction → source row → event → outcome replica → derived label/coverage; verify outcome lag, source/replica behavior, reset, and the documented metrics.
- [ ] 5.2 Update README/docs/architecture for `transaction_outcomes`, the source/replica, the feedback endpoint/event, the removed feature labels, the read-time label view, and the demo UI.
- [ ] 5.3 Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `openspec validate --all`, and the golden path; rebuild/verify the source stack. No snapshots, retries, or policy changes.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.
