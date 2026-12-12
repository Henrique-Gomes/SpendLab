# Proposal

## Why

The service split deliberately keeps the analytics feature store on Postgres so the extraction can be reviewed and verified on its own. The target architecture calls for a columnar analytics store; ClickHouse is the chosen engine. Swapping the store after the simopt service boundary exists isolates storage-engine risk from topology risk and keeps rollback simple: the feature store is derived and rebuildable from the ledger's event stream.

## What Changes

- Add a ClickHouse service and move the derived `PolicyFeatureRow` store from the split's `db-analytics` Postgres database to ClickHouse. Policies and policy versions stay in the transactional `db-control` Postgres; the ledger and queue stores do not change.
- **BREAKING** Replace the Postgres analytics schema with a ClickHouse `policy_feature_rows` table: `ReplacingMergeTree` ordered by `(feature_version, transaction_id)`, `DateTime64(3, 'UTC')` timestamps, integer cents, and low-cardinality label strings.
- **BREAKING** The consumer inserts batches; every analytics read uses `FINAL` so duplicate deliveries collapse to one row. Unknown versions and invalid payloads are still dropped, and loss is still accepted.
- **BREAKING** Docker Compose becomes `db-ledger`, `db-queue`, `db-control`, `clickhouse`, `init`, `ledger`, `simopt`, and `web`. Init applies the ledger and control Prisma migrations, bootstraps the ClickHouse table, and seeds through the ledger.
- Update simopt health and data summary to probe ClickHouse and derive watermark/lag from ClickHouse counts; reset truncates the ClickHouse table and clears control drafts.
- Preserve parity: after a complete drain, ClickHouse rows queried with `FINAL` must match the reference feature rows, the 30,010-row count, the ledger fingerprint, and the documented metrics. All simulation/optimization contracts remain unchanged.
- No ledger, queue, or control-store behavior change; no run model, retries, outbox, snapshots, or automatic activation.

## Capabilities

### New Capabilities

- `clickhouse-analytics`: the ClickHouse feature store, its table layout and `FINAL` read semantics, the batched ingest path, parity after drain, reset, and health/watermark reporting.

### Modified Capabilities

- `platform-operations`: deployment, compose/init ordering, per-service health, commands, golden-path reset, and determinism now reference ClickHouse as the analytics store.
- `spend-dataset`: feature rows, reset, and dataset parity move from the analytics Postgres database to ClickHouse, with `FINAL` deduplication.
- `policy-simulation`: simulator reads use the ClickHouse store and `FINAL`; dataset metadata still reports the watermark and lag.

## Impact

- `apps/simopt`: replace the analytics Postgres adapter with a ClickHouse client and batched inserts/reads; policies continue through Prisma on `db-control`.
- Infra: add the ClickHouse service, init DDL bootstrap, environment variables, healthcheck, and compose ordering; remove `db-analytics` from the runtime (the Postgres analytics schema can be deleted after parity).
- Tests: ClickHouse table/client and `FINAL` read tests; consumer idempotency/parity integration; updated e2e reset/drain; documented numbers unchanged.
- Docs/specs: platform, dataset, and simulation specs; README, decisions, and backlog note the ClickHouse store and the removed analytics Postgres.
- Sequencing: this change assumes `split-ledger-and-simopt` is applied and archived. It is the prerequisite; do not implement both in one change.
