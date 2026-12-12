# Rollback: the analytics store back to Postgres

How to undo `adopt-clickhouse-analytics` — return the analytics store to the split's
`db-analytics` Postgres adapter — and the evidence that the recreation produces the reference
feature rows exactly.

`openspec/changes/adopt-clickhouse-analytics/` is the authority for the swap itself; this file is
operator context, not a behavior contract.

## What rollback means here

The feature rows are **derived** from the ledger's `TransactionCreated` v1 event stream. Nothing in
the analytics store is primary data, so rollback is:

1. a **code revert** of the engine swap (restore the Postgres adapter), and
2. a **re-drain** of the ledger's event stream into that Postgres store.

There is no snapshot, backup, dump, dataset version, or restore artifact, and no ledger or policy
migration: `db-ledger`, `db-queue`, and `db-control` do not move, and the policy/version rows with
their stored metrics are not rewritten. `prisma/analytics` (the Postgres schema and its single
`0001_init` migration) and the `analytics-data` volume are kept in the runtime for exactly this
reason.

## What the revert restores

The reference state is the split archive commit `7aaa756d17863b04898184afced4ddadb8420c64`
(`Archive split-ledger-and-simopt`), which is the commit immediately before the three ClickHouse
commits:

| Commit | Change |
| --- | --- |
| `6fcd37a` | ClickHouse 1: store and client (service, DDL, client, config, Compose) |
| `5ecd17e` | ClickHouse 2–3.2: `FINAL` store swap and parity (consumer write, all reads, stats, reset) |
| `0ede89c` | ClickHouse 3.3–4.2: runtime switch, init/e2e/docs |

At `7aaa756` the Postgres analytics path is:

- **write** — `apps/simopt/src/ingest/store.ts`: Prisma upsert by `transactionId`, a full feature
  recompute, and the `IngestState` watermark in one Postgres transaction per micro-batch;
- **read** — `apps/simopt/src/sim/analytics.ts` (simulation, evaluation, optimization),
  `apps/simopt/src/analytics/stats.ts` (health/data-summary/watermark), and the unchanged
  `apps/simopt/src/sim/{labels,view,simulate}.ts`;
- **truncate** — `apps/simopt/src/admin/analytics.ts`;
- **config** — `ANALYTICS_DATABASE_URL` (`apps/simopt/src/config.ts`);
- **store** — `prisma/analytics` on a Postgres `db-analytics` (host `5436` in the split Compose).

The swap removed `apps/simopt/src/clickhouse/**`, `src/ingest/clickhouse-store.ts`,
`src/analytics/dataset.ts`, `src/sim/clickhouse-analytics.ts`, `src/sim/hypothetical.ts`, the
`@clickhouse/client` dependency, the `clickhouse` Compose service and its volume, the bootstrap
step, and the `CLICKHOUSE_*` environment.

## Steps

1. **Revert the swap.** In the main tree, `git revert 0ede89c 5ecd17e 6fcd37a` (newest first)
   restores the Postgres adapter and removes the ClickHouse service and bootstrap. The later product
   changes (`compare-metric-deltas`, `edit-policy-name`, `simulate-single-transaction`,
   `optimizer-outcome-objective`) touch some of the same files, so the revert needs three content
   resolutions: `docs/decisions.md` (keep the later decision rows), and the import/wiring hunks in
   `apps/simopt/src/policies/routes.ts` and `apps/simopt/src/server.ts` (keep the later behavior, take
   the Postgres wiring). Nothing else conflicts.
   - Alternative that does not touch the main branch: `git worktree add --detach <dir> 7aaa756` and
     run the split commit — the state this rollback was verified from.
2. **Start the Postgres analytics store.** The reverted Compose has `db-analytics`
   (`postgres:16-alpine`, host `5436`, volume `analytics-data`, `pg_isready` healthcheck):
   `docker compose up -d db-analytics`. Any Postgres 16 reachable at `ANALYTICS_DATABASE_URL` works;
   the `analytics-data` volume may be reused (stale rows are overwritten by key) or left alone.
3. **Apply the analytics chain.** `ANALYTICS_DATABASE_URL=postgresql://spendlab:spendlab@127.0.0.1:5436/spendlab_analytics
   npm run db:migrate:analytics` — the chain is unchanged since the split (`0001_init`: 
   `PolicyFeatureRow`, `FeatureMeta`, `IngestState`). Do **not** run the ledger or control chains:
   they are already current and no migration is part of the rollback.
4. **Point simopt at Postgres.** Set `ANALYTICS_DATABASE_URL` and remove
   `CLICKHOUSE_URL`/`CLICKHOUSE_DATABASE`/`CLICKHOUSE_USER`/`CLICKHOUSE_PASSWORD` from simopt's
   environment and `.env`. `CONTROL_DATABASE_URL`, `QUEUE_DATABASE_URL`, and `LEDGER_URL` are
   unchanged.
5. **Re-drain the ledger.**
   - If events are still queued, `POST :4020/admin/drain` applies them into Postgres (the consumer
     upserts by `transactionId` and advances `IngestState`).
   - If the queue is already drained (the normal end state of the ClickHouse runtime: 30,010
     completed jobs, 0 pending), republish from the ledger. `POST /api/data/reset` is the product
     path: purge the queue, truncate the (reverted) analytics store, delete non-baseline policy
     versions, truncate and reseed the ledger deterministically, republish 30,010 events, drain
     synchronously, and restore `pv_baseline`. It is the same sequence as init
     (`db:seed:ledger` → drain → `db:seed:simopt`), which is also the manual fallback.
   No data is copied out of ClickHouse; there is nothing to snapshot.
6. **Verify.** 30,010 rows and 30,010 distinct `transactionId`; fingerprint
   `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb`; 57.9% review, 11.8% bad
   approvals, 6.1% deny, $212,072 review cost; `lag` 0. The split's parity suite
   (`apps/simopt/src/ingest/parity.integration.test.ts` at `7aaa756`, run with the three disposable
   `*_TEST_DATABASE_URL` stores) is the acceptance test.
7. **Remove ClickHouse** when convenient. After the revert nothing reads it; stopping/removing the
   `clickhouse` service and its volume is cleanup, not part of correctness.

## How the rollback was verified (2026-12-12, task 4.3)

Isolated, with no named volume, no main store, and no main branch touched:

- a temporary `git worktree` at `7aaa756` (66 MB; `node_modules` linked from the main checkout
  except the two workspace packages, which resolve to the worktree, and the three Prisma clients
  generated inside it);
- four disposable `postgres:16-alpine` containers with `tmpfs` data directories on host ports
  `55433`–`55436` (`db-ledger`, `db-queue`, `db-control`, `db-analytics`), migrated from the split
  worktree with `prisma migrate deploy`;
- the split Compose stack was **not** built (the existing images are the ClickHouse runtime);
  the split services ran from source (`tsx`) against those stores.

Sequence: migrate the three chains → run the split parity suite (which runs the real ledger seed and
the real consumer drain) → start the split ledger (`:4110`) and split simopt (`:4120`) against the
same stores → `db:seed:simopt` → `/health`, `/api/data/summary`, `POST /api/simulate`,
`POST /api/optimize`.

Evidence from the disposable Postgres `db-analytics`:

| Check | Result |
| --- | --- |
| `PolicyFeatureRow` rows / distinct `transactionId` / `sum(amountCents)` | 30,010 / 30,010 / 464,058,200 |
| Labels | 5,400 `bad`, 24,610 `clean`, 0 `unknown` |
| `FeatureMeta` | `features-v1`, fingerprint `63ada325…d7fb`, seed 1337, rowCount 30,010, lastTransactionAt `2025-11-30T23:56:00Z`, labelAsOf `2026-02-28T23:59:59.999Z`, `risk-engine-sim@1`, calibration `null` |
| `IngestState` | processedEventCount 30,010, watermark and `lastEventId` set |
| `db-queue` | 30,010 `completed` jobs, 0 `created`/`active` |
| Fingerprint recomputed from the stored rows | `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb` (30,010 rows, 464,058,200 cents, first `txn_011923`, last `txn_026200`) |
| Split parity suite (`drains the seeded event stream into feature rows identical to the reference`) | **1 passed** in 142.68 s (drain 123.82 s): 30,010 processed, 0 dropped, 0 mismatched rows across every compared column, and its metric assertions 57.9% / 11.8% / 6.1% / 21,207,200 cents |

Evidence from the split HTTP read path over the restored adapter:

| Call | Result |
| --- | --- |
| `GET :4120/health` | `analytics: up` via `ANALYTICS_DATABASE_URL`, `featureRows` 30,010, `lag` 0, dataset fingerprint `63ada325…d7fb` |
| `GET :4120/api/data/summary` | dataset fingerprint/rowCount, baseline policy `pol_corp_spend`/`pv_baseline` active |
| `db:seed:simopt` | created the baseline from the Postgres rows: review 17,368 (`reviewRate` 0.5787404198600467), bad approvals 1,276 (0.1179951914185315), deny 1,828 (0.06091302899033656), review cost 21,207,200 cents, configHash `263aabdc…5162` |
| `POST :4120/api/simulate` (`pv_baseline` vs `pv_baseline`, 2025 window) | 200, 30,010 decisions in 5.1 s: reviewRate 0.5787404198600467 (57.9%), badApprovalRate 0.1179951914185315 (11.8%), denyRate 0.06091302899033656 (6.1%), reviewCostCents 21,207,200 ($212,072), totalAmountCents 464,058,200, lag 0 |
| `POST :4120/api/optimize` (default knobs) | 200: 7 evaluations in 2,339 ms, candidate 20.4% review / 5.78% bad approvals / 6.09% deny, 3 policy diffs, feasible, lag 0 |

## Main ClickHouse state after the exercise

The delivered runtime was left untouched and re-checked:

- `docker compose ps`: eight services — `db-ledger`, `db-queue`, `db-control`, `clickhouse`,
  `ledger`, `simopt`, `web` healthy, `init` exited 0.
- `GET /api/health` through the web proxy before and after the rollback run: identical `dataset`
  (fingerprint, rowCount 30,010), `ledger`, and `ingest` blocks, `featureRows` 30,010, `lag` 0, and
  the analytics store reported as `CLICKHOUSE_URL`.
- `policy_feature_rows FINAL`: count 30,010, distinct 30,010, `sum(amount_cents)` 464,058,200;
  `ingest_state FINAL`: `processed_event_count` 30,010 and an unchanged `updated_at`; two tables in
  the `spendlab` database.
- `GET /api/data/summary` baseline metrics from the ClickHouse read path: review 17,368, bad
  approvals 1,276, deny 1,828, review cost 21,207,200 — equal to the Postgres rebuild above.

Cleanup: the worktree was removed (`git worktree list` shows only the main checkout), the four
disposable containers were deleted, no named volume was deleted (seven before and after:
`spendlab_{ledger,queue,control,clickhouse,analytics}-data`, `spendlab_spendlab-fresh-data`, and one
unnamed image-layer volume), no image was built, and the repository stayed clean on `overnight`.

## Limitations of this verification

- The split Compose stack was not rebuilt, so the `db-analytics` service wiring (port `5436`,
  healthcheck, volume, `init`/simopt environment) is documented from the split commit and was not
  re-exercised in Compose; the adapter itself was exercised from source against disposable stores.
- The literal `git revert` on top of the later product commits was surveyed for conflicts only — the
  three resolutions named in step 1 are measured, but that reverted tree was not built, typechecked,
  or run. The runnable rollback state verified end to end is `7aaa756`.
- The re-drain was verified by seeding a disposable ledger (the same deterministic 30,010-event
  stream) rather than re-draining the live `db-ledger`; the live ledger, queue, and control stores
  were deliberately not written. The republish code path is the same one
  `npm run db:seed:ledger` / `POST /api/data/reset` use.
- The Postgres rebuild and the ClickHouse rows were not compared with a cross-store row digest; both
  were compared field by field against the same reference dataset (each store's parity suite) and
  their documented metrics are identical.
