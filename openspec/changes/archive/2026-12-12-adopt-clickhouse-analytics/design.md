# Design

## Context

See `proposal.md` — Why. This change assumes `split-ledger-and-simopt` has been applied: web + ledger + simopt exist, `db-ledger` and `db-queue` are unchanged, policies live in `db-control`, and feature rows currently live in `db-analytics` Postgres. Only the feature-row store moves. The service boundary, HTTP contracts, policies, and activation lifecycle stay as they are.

## Goals / Non-Goals

**Goals:**

- Store derived feature rows in ClickHouse with a deterministic `FINAL` read path.
- Keep the ledger, queue, and control stores unchanged.
- Preserve parity, the 30,010-row fixture, the fingerprint, the demo numbers, and the synchronous contracts.
- Make the swap reversible by rebuilding the feature store from the event stream.

**Non-Goals:**

- No change to service topology, ingestion semantics, policy storage, activation, evaluation, or optimizer algorithm.
- No ClickHouse storage for policies.
- No snapshots, dataset versions, cross-store transactions, retries, outbox, or DLQ.
- No language migration.

## Decisions

### One ClickHouse table keyed by feature version and transaction

`policy_feature_rows` uses `ReplacingMergeTree` ordered by `(feature_version, transaction_id)`, `DateTime64(3, 'UTC')` timestamps, integer cents, and low-cardinality label strings. The ordering key makes the logical row identity explicit and lets redelivery collapse.

Alternatives: MergeTree with an application-side dedupe table (more state); Postgres (the split's baseline); DuckDB (embedded single-writer, Node binding maturity).

### Every read uses FINAL

`ReplacingMergeTree` merges duplicates asynchronously, so simulation, optimization, evaluation, and the decision table read with `FINAL` (or an equivalent deterministic dedupe). The watermark identifies the analytics state; the `FINAL` view is the row set used for decisions.

Alternatives: `OPTIMIZE` after every batch (expensive and still not a read guarantee); no dedupe (duplicates would appear before merges); a materialized deduped view (extra pipeline).

### Consumer batches inserts

The existing ordered micro-batch consumer writes feature rows in batches; redelivery is idempotent by the table key. Unknown versions and invalid payloads are dropped, and loss remains acceptable. The consumer gains no retry, outbox, or DLQ.

Alternatives: one insert per row (slow); a separate relay (banned); transactional outbox (banned).

### Policies stay in Postgres

`Policy` and `PolicyVersion` stay in `db-control` because they need transactional uniqueness, read-after-write, and updates to the active pointer. ClickHouse is for the derived scan-heavy rows only.

Alternatives: ClickHouse for policies (no unique constraints and weak read-after-write); one store for both (couples the control plane to analytics).

### Deployment: three Postgres databases plus ClickHouse

Compose runs `db-ledger`, `db-queue`, `db-control`, `clickhouse`, `init`, `ledger`, `simopt`, and `web`. Init applies the ledger and control Prisma migrations, bootstraps the ClickHouse table, and seeds through the ledger. `db-analytics` Postgres is removed from the runtime after parity. Health probes `db-control` and ClickHouse; reset truncates ClickHouse and control drafts.

Alternatives: keeping the Postgres analytics store as a fallback (duplicate state); a separate ClickHouse cluster (unnecessary at 30k).

### Parity and rollback

The ClickHouse rows read with `FINAL` must match the reference rows, the 30,010 count, the ledger fingerprint, and the documented metrics before the old Postgres store is removed. Because the store is derived, rollback is code revert plus re-draining the ledger into the Postgres adapter; no ledger data migration is needed.

Alternatives: dual-write during migration (extra failure mode and state); snapshotting the Postgres table (banned).

## Risks / Trade-offs

- **Async merges** → all reads use `FINAL`; tests query with `FINAL`.
- **Field mapping** → parity test compares every feature row and metric before removing Postgres.
- **ClickHouse operations** → one service, healthcheck, idempotent DDL, documented bootstrap command.
- **Batch sizing** → the consumer keeps ordered micro-batches; tune only if parity or latency fails.
- **Stale analytics** → watermark/lag remain in health and data summary; determinism is scoped to the `FINAL` state.
- **Rollback** → the derived store can be rebuilt; no ledger or policy migration.

## Migration Plan

1. Add the ClickHouse service, table DDL, and client; keep the Postgres analytics store in place while parity runs.
2. Point the consumer at ClickHouse with batched inserts; run the parity test with `FINAL`.
3. Point simulation/optimization/evaluation reads at ClickHouse with `FINAL`; verify the documented numbers.
4. Update compose/init/health/reset; remove `db-analytics` from the runtime.
5. Update e2e/docs; archive after a green run.
6. Rollback: restore the Postgres adapter, re-drain the ledger, and remove ClickHouse.

## Open Questions

None. The split is the prerequisite; the ClickHouse table and `FINAL` semantics are specified, and the policy store stays Postgres.
