# Tasks

## 1. ClickHouse store and client

- [ ] 1.1 Add the ClickHouse service to Compose with a healthcheck and the `policy_feature_rows` DDL (`ReplacingMergeTree`, order key `(feature_version, transaction_id)`, `DateTime64(3, 'UTC')`, integer cents, low-cardinality labels); verify the table is created idempotently and the healthcheck passes.
- [ ] 1.2 Add the ClickHouse client and a typed feature-row mapper to simopt; verify connection startup and the health probe.
- [ ] 1.3 Add a bootstrap command for the ClickHouse DDL and document it; verify running it twice is idempotent.

## 2. Consumer and read path

- [ ] 2.1 Switch the queue consumer to batched ClickHouse inserts while keeping ordered micro-batches and the existing drop rules; verify duplicate delivery, out-of-order-within-batch, unknown version, and invalid payload tests pass.
- [ ] 2.2 Switch simulation, optimization, evaluation, and decision-table reads to ClickHouse with `FINAL`; verify a duplicate insert is returned once by every read path.
- [ ] 2.3 Derive the ingest watermark and lag from ClickHouse counts in `GET /health` and `GET /api/data/summary`; verify positive lag with pending events and zero after a drain.

## 3. Parity, reset, deployment, and docs

- [ ] 3.1 Add the parity integration test: seed → drain → compare every `FINAL` row to the reference feature rows; verify 30,010 rows, the fingerprint, and the documented review, bad-approval, deny, and review-cost numbers.
- [ ] 3.2 Update reset to truncate the ClickHouse table and clear control-store drafts; verify the ledger and queue reset steps are unchanged and a service failure returns 500/503 as specified.
- [ ] 3.3 Update Compose and init: keep `db-ledger`, `db-queue`, and `db-control`; add `clickhouse`; remove `db-analytics` from the runtime; init applies the ledger/control migrations, bootstraps ClickHouse, and seeds; verify a clean `docker compose up --build` from an empty volume.
- [ ] 3.4 Update `.env.example`, README, decisions, and backlog for the ClickHouse store and the removed analytics Postgres; verify the documented commands and ports match Compose.

## 4. Verification

- [ ] 4.1 Update `scripts/e2e.ts` for the ClickHouse reset/drain/parity path; verify the golden path passes.
- [ ] 4.2 Run `npm run verify` and `openspec validate --all`; verify lint, unit tests, builds, and specs pass.
- [ ] 4.3 Verify rollback: restore the Postgres analytics adapter, re-drain the ledger, and confirm the reference rows are rebuilt; then restore ClickHouse.

## Workflow follow-up

- Apply this change only after `split-ledger-and-simopt` is applied and archived; it assumes the simopt boundary and the control store.
- Archive this change with `openspec-archive-change` after review and a green verification run.
