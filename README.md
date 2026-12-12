# SpendLab

Corporate spending policy manager: versioned policies, a deterministic simulator, and a guarded optimizer over seeded transaction history.

Topology: three deployables — a Next.js UI (`apps/web`), a ledger service (`apps/ledger`), and a simulator/optimizer service (`apps/simopt`) — over three Postgres stores and the ClickHouse analytics store. Simulation and optimization are synchronous and stateless. Transaction ingestion is a fire-and-forget event stream: loss is accepted, duplicate deliveries collapse, and lag is visible. The diagrams for all of it — containers, deployment, components, ingestion, evaluation, simulation, optimizer, policy lifecycle, and the data model, plus the API inventory — are in [`docs/architecture.md`](docs/architecture.md).

> **Status.** The split is implemented and archived: three deployables (`apps/web`, `apps/ledger`, `apps/simopt`), three Postgres stores plus ClickHouse, the multi-target Dockerfile, and the eight-service Compose stack. `scripts/e2e.ts` runs the golden path against the composed stack — health through the proxy, the orchestrated reset with its synchronous drain, the baseline replay, the default optimizer, accept/compare/draft replay, the activation contract, and a final reset that restores the seeded baseline policy. `apps/web` is UI-only: no Prisma dependency, no `app/api/**` route handlers, and no seed or backend logic — every read goes to the services over HTTP and every client `/api/*` call is proxied by the rewrites.
>
> **ClickHouse analytics store.** `openspec/changes/adopt-clickhouse-analytics` phases 1–3 are implemented: Compose runs a `clickhouse` service (host `8123`, named volume, healthcheck), `init` bootstraps the `policy_feature_rows` and `ingest_state` tables idempotently, the ingestion consumer inserts feature rows in ordered micro-batches, and simulation, optimization, evaluation, the data summary, and health all read ClickHouse with `FINAL`. The `db-analytics` Postgres service is **removed from the runtime**; its schema (`prisma/analytics`) and named volume are retained only for the rollback path. Tasks 4.1–4.3 are done — the e2e update, the full lint/typecheck/test/build/validate run, and the rollback verification, which rebuilt the reference 30,010 feature rows in the split's Postgres adapter (fingerprint `63ada325…d7fb`, 57.9% review / 11.8% bad approvals / 6.1% deny / $212,072) with the ClickHouse runtime left untouched; `docs/rollback-clickhouse.md` holds the steps and evidence. Only archiving remains.

## Topology

| Deployable | Role | Stores / ports |
| --- | --- | --- |
| `apps/web` | Next.js UI only. No Prisma and no domain imports. `next.config.ts` rewrites `/api/*` to simopt and `/ledger/*` to the ledger; server components fetch the services instead of a database. | web on host `3000` |
| `apps/ledger` | Fastify service: `POST /transactions`, the read-only `GET /master-data` listing the manual transaction builder selects from, deterministic seed loader, `TransactionCreated` v1 publisher, health, and reset. | own `db-ledger` on host `5433`; internal service port |
| `apps/simopt` | Fastify service: ingestion consumer, ingest watermark and lag, policy and policy-version API, synchronous simulation, evaluation, and optimization, drain, and reset. | own `db-control` on host `5435` and the `clickhouse` analytics store on host `8123`; connects to `db-queue` on host `5434`; internal service port |
| `init` | One-shot: applies the ledger and control Prisma migration chains, bootstraps the ClickHouse tables, and seeds through the ledger ingest path. `web` never migrates or seeds. | — |

`db-queue` is a dedicated Postgres instance holding only the `pgboss` schema; it is transport for `TransactionCreated` events and has no product tables. `clickhouse` holds the derived analytics rows (`policy_feature_rows`) and the ingest watermark (`ingest_state`); it replaces the Postgres `db-analytics` store the split used to ship.

Packages and schemas:

- `packages/domain` and `packages/optimizer` receive the pure code unchanged; npm workspaces connect the packages to the apps.
- `prisma/ledger` and `prisma/control` hold the runtime schemas and migration chains. `prisma/analytics` is retained for the rollback path only (`docs/rollback-clickhouse.md`, task 4.3) and is not migrated by `init` or `npm run db:migrate`. `db-queue` is managed by pg-boss, not Prisma; ClickHouse's schema is created by `npm run clickhouse:bootstrap`, not Prisma.

## Ingestion

- The ledger commits a transaction batch, then publishes one `TransactionCreated` v1 event per transaction to `db-queue`. A publish failure does not roll back the commit or fail the request.
- There is no outbox, relay, automatic retry, dead-letter queue, or backoff. Loss is accepted and leaves a permanent gap until a reset.
- The simopt consumer processes ordered micro-batches and inserts one `policy_feature_rows` row per `transactionId` into ClickHouse; `ReplacingMergeTree` ordered by `(feature_version, transaction_id)` plus `FINAL` reads make duplicate deliveries collapse to one logical row. Unknown schema versions and invalid payloads are dropped without failing the process.
- Simopt reports the last processed event time, processed count, feature-row count (`FINAL`), and lag against the ledger totals in health and data-summary responses. Lag is zero once the pipeline is caught up.
- `POST /admin/drain` processes everything currently queued and returns the processed count: a deterministic readiness seam, not a job lifecycle. There is no run id, progress endpoint, status URL, or cancel.
- Reset is orchestrated across the two services: purge queued events, truncate the ClickHouse tables, delete every non-baseline policy version and restore `pv_baseline`, truncate and reseed the ledger, republish, and drain.

## Manual transaction builder

The data screen (`/data`) can send one real transaction through the live pipeline
without reseeding. It is the operator's way to exercise ledger → pg-boss → consumer
→ ClickHouse with a transaction they chose:

- **Master data comes from the ledger.** `GET /master-data` (read-only, reached as
  `/ledger/master-data` through the web rewrite) returns the seeded departments,
  employees, and merchants with the fields the payload needs: ids, names,
  department, seniority, country, merchant category/country, and approved-vendor
  status. The form selects from that list, so the payload matches the master data
  intake validates against and cannot raise `MASTER_DATA_CONFLICT`.
- **One transaction per submission.** The form collects amount, currency,
  occurrence time (read as UTC), description, and the story flag, mints a
  transaction id, and posts exactly one item to `POST /ledger/transactions`. The
  ledger keeps its validation, master-data checks, commit-then-publish, and
  fire-and-forget semantics; there is no new write endpoint, schema, retry, outbox,
  or DLQ.
- **Intake only.** No policy is evaluated when the transaction is created, and the
  web app stores nothing: the row lives in `db-ledger` and, after the consumer
  applies it, in ClickHouse.
- **Unlabeled by design.** The payload omits the label and risk-engine fields, so
  the ledger stores `riskOutcome` `unknown`, `riskType` `none`, and
  `outcomeSource` `pending`. The row is never counted as clean or bad; it is
  reported as unknown and lowers label coverage by one.
- **Accepted is not consumed.** The form shows the ledger's 201
  (`{ accepted, rejected }`) immediately, then the pipeline numbers — ledger count,
  feature rows, and lag — read from `GET /api/data/summary`. While lag is non-zero
  the event is still queued and the feature row does not exist yet; once the
  consumer applies it, the row appears and lag returns to zero. There is no polling
  contract: the form refreshes once after the submit and on demand.
- **Reset removes it.** `POST /api/data/reset` truncates the ledger and the
  analytics tables, so the manual transaction and its feature row go with the rest
  of the sandbox state. There is no separate delete endpoint.

## Run

Docker (three Postgres stores + the ClickHouse analytics store, one-shot migrations + bootstrap + seed + drain + baseline, then the three deployables):

```bash
docker compose up --build
# http://localhost:3000
```

Compose runs `db-ledger` (host 5433), `db-queue` (5434), `db-control` (5435),
`clickhouse` (8123, the analytics store), `init`, `ledger`, `simopt` (neither service
publishes a host port; both are reached through web's rewrites only), and `web` (3000). `init` applies
the ledger and control migration chains, bootstraps the ClickHouse database and tables, seeds the
ledger through its ingest path, waits for simopt's health, drains the queue to zero lag, and seeds the
baseline policy; `web` starts only after `init` exits 0 and both services are healthy. A clean init
takes about a minute on a clean volume (53 s measured with the ClickHouse store);
`docker compose logs -f init` follows it. The web image bakes
`SIMOPT_URL=http://simopt:4020` and `LEDGER_URL=http://ledger:4010` into the Next rewrites at build
time (Compose passes both as build args) and sets the same values as runtime env for the server
components.

Local development (stores in Docker, the three deployables on the host):

```bash
cp .env.example .env       # reference values; the services do not read this file
set -a; . ./.env; set +a   # export the store URLs, ClickHouse settings, and both service URLs
docker compose up -d db-ledger db-queue db-control clickhouse
npm install --include=dev
npm run clickhouse:bootstrap  # ClickHouse database + policy_feature_rows + ingest_state (idempotent)
npm run db:generate        # the ledger, control, and (rollback-only) analytics Prisma clients
npm run db:migrate         # the ledger and control migration chains
npm run db:seed:ledger     # 30,010 deterministic rows, one event each
npm run dev:ledger         # terminal 1: :4010
npm run dev:simopt         # terminal 2: :4020
curl -fsS -X POST http://127.0.0.1:4020/admin/drain   # drain to lag 0
npm run db:seed:simopt     # baseline policy from the drained ClickHouse rows
npm run dev                # terminal 3: web on :3000
```

The seed order is fixed — `clickhouse:bootstrap` → `db:migrate` → `db:seed:ledger` → drain
(`POST /admin/drain`) → `db:seed:simopt` — because the baseline policy's stored metrics are computed
from the drained ClickHouse rows. `npm run db:seed` is the ledger step only. Root commands cover
every workspace: `db:migrate` and the `db:*` commands delegate to the owning workspace, and `build`,
`typecheck`, `lint`, `test`, and `verify` run across all of them. `npm run db:migrate` applies the two
runtime chains; `npm run db:migrate:analytics` still exists for the rollback path
(`docs/rollback-clickhouse.md`) but nothing in the runtime uses it. The web app owns no schema:
`apps/web` has no Prisma dependency and its client `/api/*` calls are proxied by `next.config.ts` to
simopt.

Reset the sandbox from `/data` or `POST /api/data/reset`. Reset purges queued events, truncates the
ClickHouse feature and watermark tables, deletes every policy version except `pv_baseline` (restoring
it as the active version), truncates and reseeds the ledger through the ingest path, republishes one
event per transaction, and drains them synchronously — about 35 s in the Compose stack (33.5 s and
34.0 s measured for the two e2e resets, and ~29 s per case in the reset integration suite), with no
progress endpoint and no cancel. Drafts and activations are lost; the seeded dataset and the seeded
baseline policy come back.

Compose starts eight services. One deviation from the pre-split wording: `ledger` and `simopt`
must be running before `init` finishes, because `init` calls simopt's `POST /admin/drain`; both boot
against the stores (answering 503 until the migrations land) and are healthy before `web` is allowed
to start.

## ClickHouse analytics store

The analytics store is ClickHouse: the consumer writes it and every read (simulation, optimization,
evaluation, the data summary, health) goes through it. `db-analytics` Postgres is gone from the
runtime.

| Piece | What exists |
| --- | --- |
| Service | Compose `clickhouse`, image `clickhouse/clickhouse-server:26.8.62.8-alpine`, HTTP interface on host `8123`, named volume `clickhouse-data`, healthcheck `clickhouse-client … --query "SELECT 1"` |
| Credentials | development defaults `spendlab` / `spendlab`, database `spendlab` (same convention as the Postgres stores; see `.env.example`) |
| Tables | `spendlab.policy_feature_rows`: `ReplacingMergeTree` ordered by `(feature_version, transaction_id)`, `DateTime64(3, 'UTC')` timestamps, integer cents (`Int64`), `LowCardinality(String)` label columns, `Bool`/`UInt32` flags and counts, `Float64` z-score, and `created_at DateTime64(3, 'UTC') DEFAULT now64(3)`. `spendlab.ingest_state`: `ReplacingMergeTree(updated_at)` ordered by `id`, one `current` row holding the consumer watermark and processed-event counter |
| Client | `apps/simopt/src/clickhouse/` — `@clickhouse/client` connection (lazy, so a dead store never blocks boot), a `SELECT 1` health probe reported as `analytics`/`clickhouse` in `GET /health`, a typed `FeatureRowInput` ↔ snake_case mapper, and the batched insert/`FINAL` read seam |
| Bootstrap | `npm run clickhouse:bootstrap`: `CREATE DATABASE IF NOT EXISTS` + `CREATE TABLE IF NOT EXISTS` for both tables, then verifies engine, sort key, and column types. Idempotent — a second run creates nothing and exits 0. `init` runs it after the Prisma migrations |
| Removed | The `db-analytics` Postgres service and its host port `5436`. `prisma/analytics` and the `analytics-data` volume are retained only so the rollback path can restore the adapter and re-drain into Postgres (`docs/rollback-clickhouse.md`) |

The tables are derived and rebuildable: they hold no snapshot, dataset version, or backup artifact.
If the layout drifts, the bootstrap fails with the exact mismatch instead of adopting it; drop the
tables, re-run the bootstrap, and drain the ledger to rebuild.

```bash
export CLICKHOUSE_URL=http://127.0.0.1:8123 CLICKHOUSE_DATABASE=spendlab \
       CLICKHOUSE_USER=spendlab CLICKHOUSE_PASSWORD=spendlab
npm run clickhouse:bootstrap   # safe to run any number of times
```

## Demo flow

1. Dashboard: baseline review rate, bad approvals, review cost, dataset and pipeline state.
2. Simulator: run the active policy over the analytics feature rows; open any decision to see its checks.
3. Single-transaction builder (`/simulator/one`): fill every policy input, derive the time fields from the occurrence timestamp, and evaluate one hypothetical transaction. The action, reason, matched and suppressed hits, and every check appear in place; nothing is stored and a reload discards the result.
4. Data screen: send one **real** transaction from the manual transaction builder — pick a seeded employee and merchant, set the amount and occurrence time, submit, and watch the ledger count, feature rows, and lag. Accepted is queued: the feature row appears once the consumer applies the event. The row is unlabeled (`unknown`/`pending`), so it is never counted as clean or bad.
5. Optimizer: select knobs, pick the target and the bad-approval measure, set the caps, run the search, inspect the target cut, the diff, and the flips.
6. Accept the candidate as a draft from the optimizer.
7. Re-run the simulator with the draft against v1.
8. Activate the draft — or save and activate from the version editor in one confirmed step; the dashboard and simulator default to the new active version.
9. Reset: counts, analytics rows, the fingerprint, the manual transaction, and the active `pv_baseline` policy return to the seeded baseline after a drain.

Current seed: 30,010 transactions, 107 employees, 207 merchants, 57.9% baseline review rate, 11.8% bad approvals. The optimizer's default 3-knob run — target manual approvals, measure rate — reaches 20.4% review with lower bad approvals and an unchanged deny rate.

## Labels and the risk score

Transactions are not judged against a stored oracle. The deterministic ledger seed derives each
label as of a label date with a 90-day maturation window and ships it in the `TransactionCreated`
event; simopt stores it on the analytics feature row (the split removed the `OutcomeEvent` table):

| `riskOutcome` | Meaning | `outcomeSource` |
| --- | --- | --- |
| `bad` | a bad outcome was observed at or before the label date | `chargeback`, `audit_finding` |
| `clean` | the window elapsed with no bad outcome | `manager_override`, `assumed_clean` |
| `unknown` | the window is still open | `pending` |

The default label date is `2026-02-28` (dataset end + 90 days), where every seeded row is matured.
An earlier date leaves rows `unknown`: they are reported as coverage (labeled rows / total rows) and
excluded from label-dependent rates, never counted as clean. Bad approvals divide by matured allows
and false rejections by matured rows.

`riskScore` (0–100, `risk-engine-sim@1`) is a decision-time estimate, not a label. It is report-only
in this build: it never enters `PolicyContext`, no policy rule or optimizer knob references it, and
per-band calibration on the dashboard and data screen is diagnostic. See `docs/labels.md`.

After the split, label and score fields travel in the `TransactionCreated` payload so the consumer can
persist them for metrics. They still never enter `PolicyContext` or the evaluator.

## Stack

Next.js 16.5 · React 19 · TypeScript · Fastify · Prisma 6 · Postgres 16 (three stores) · ClickHouse (analytics store) · pg-boss · Tailwind 4 · Vitest · npm workspaces · Docker Compose.

## Data

Store ownership:

| Store | Tables | Purpose |
| --- | --- | --- |
| `db-ledger` | `Transaction`, `Department`, `Employee`, `Merchant`, seed metadata | Transactions and master data; the seed fingerprint is ledger-side |
| `db-queue` | `pgboss` schema | `TransactionCreated` v1 events only |
| `db-control` | `Policy`, `PolicyVersion` | Stable policy identity, immutable versions with version name/description and config, one active version, and optional metrics |
| `clickhouse` | `policy_feature_rows`, `ingest_state` | The analytics store: one live row per delivered transaction (policy inputs, aggregates, label fields, report-only risk-engine score) and the ingest watermark. The Postgres `db-analytics` store of the split is retired; `prisma/analytics` stays only for the rollback path (`docs/rollback-clickhouse.md`) |

No dataset snapshots, no `datasetVersion`, no files. Simulators pin `occurredAt <= asOf` and `featureVersion`; labels pin `labelAsOf`. The analytics table is live and derived: it lags the ledger and its row count can be lower when events are lost. There is no decision-history or approval table: decisions are simulation response bodies, approvals are out of scope, and the split deleted the pre-split `TransactionDecision` and `ApprovalRequest` models with the root schema.

A manual transaction from the data screen (§ [Manual transaction builder](#manual-transaction-builder)) joins the same live tables: one `Transaction` row in `db-ledger`, one event, and one unlabeled feature row in ClickHouse once the consumer applies it. It is `unknown`/`pending`, so it is excluded from label-dependent rates instead of being counted as clean, and a reset removes it with the rest of the seeded state.

## API

The paths and payloads of the pre-split API are unchanged except for version metadata: `POST /api/policies/:id/versions` now takes the required version `name` and optional `description`, the policy-level rename (`PATCH /api/policies/:id`) was removed, and `POST /api/policies/:id/versions/activate` is the editor's Save and Activate action — the same payload with a different control transaction; the draft path and existing-draft activation are unchanged. Simopt serves the API behind the Next rewrites.

| Endpoint | Owner | Purpose |
| --- | --- | --- |
| `POST /transactions` | ledger | Batch intake; persists, commits, then publishes events |
| `GET /master-data` | ledger | Read-only departments, employees, and merchants for the manual transaction builder (`/ledger/master-data` through the web) |
| `GET /health` | ledger, simopt | Per-service store status; simopt adds dataset metadata, watermark, and lag |
| `POST /admin/reset` | ledger, simopt | Per-service reset steps; internal, orchestrated by the data-screen reset |
| `POST /admin/drain` | simopt | Process queued events; deterministic test seam, not a job lifecycle |
| `GET /api/health` | simopt | DB and dataset status, proxied by web |
| `GET /api/data/summary` | simopt | Counts, baseline summary, label coverage, story sample, pipeline state |
| `POST /api/data/reset` | simopt | Orchestrated sandbox reset across services |
| `GET /api/policies`, `/api/policies/:id` | simopt | Policy versions |
| `POST /api/policies/:id/versions` | simopt | Save a named draft version `{ config, name, description? }` (policy editor or optimizer accept) |
| `POST /api/policies/:id/versions/activate` | simopt | Save and Activate: the same payload, creating one version already active, archiving the previous active, and moving the pointer in one transaction |
| `POST /api/policies/:id/activate` | simopt | Activate an existing draft; archives the previous active |
| `GET /api/policies/:id/compare?from=&to=` | simopt | Structural diff |
| `POST /api/simulate` | simopt | Full replay; metrics + compact decisions + flips |
| `GET /api/evaluate` | simopt | One stored transaction's full check list |
| `POST /api/evaluate` | simopt | Hypothetical transaction: `{ policyVersionId, context }` → the decision and every check; nothing is stored |
| `POST /api/optimize` | simopt | Guarded coordinate hill climb; returns a proposal |

`POST /api/simulate` returns the full 30k decision list (~19 MB) for client paging. Server-side paging is the next scale step.

`POST /api/evaluate` is the single-transaction builder's endpoint. The body is
`{ policyVersionId, context }`, where `context` is a complete `PolicyContext`
(identity, occurrence time, amount and currency, employee/department/seniority/country,
merchant/category/country/approved-vendor, spend aggregates, velocity and duplicate
counts, z-score, new-merchant and country-mismatch flags, story flag). The service
reads the policy version from `db-control`, calls the pure evaluator, and returns
`{ decision, policyVersion }` with all 12 checks. It writes no transaction, feature
row, label, or result; the analytics store is not read. Invalid payloads answer
`400 INVALID_PAYLOAD`, unknown versions `404 POLICY_VERSION_NOT_FOUND`. Outcome
labels and risk-engine fields are not part of the schema: a payload that carries
them is rejected, and the evaluator never reads them. The builder at
`/simulator/one` derives `hourOfDay`, `dayOfWeek`, and `isWeekend` from the chosen
timestamp in UTC and keeps the result in component state only, so a reload loses
it.

Label fields in responses:

- Compact decisions and the evaluation detail carry `riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`, and the risk-engine score (`riskScore`, `riskEngineVersion`, `riskScoreAsOf`). `expectedAction` is no longer returned.
- Simulation and optimizer responses report `labelAsOf`, labeled rows, unknown rows, coverage, the ingest watermark, and lag; the data summary and health endpoint report the same metadata plus the calibration bands.

## Optimizer contract

- One selectable target per run: manual approvals (`review_rate`, default), bad approvals
  (`bad_approvals`), denials (`deny_rate`), or review cost (`review_cost`). Bad approvals are
  measured as a rate (default) or an amount, chosen per run; the target and the cap use the
  same measure.
- Deterministic coordinate hill climb over selected knobs: it accepts only a strict
  improvement in the selected target that passes every cap, halves numeric steps when no
  neighbor improves, and uses no random numbers.
- Train/validation time split; validation never guides the search.
- Caps, all relative to the split's baseline: manual approvals at most +5%
  (`maxReviewRateRelative`), bad approvals on the selected measure at most +5%
  (`maxBadApprovalRelative`), false rejections at most +1pp (`maxFalseRejectionDelta`), and
  denials at most +1pp (`maxDenyRateDelta`).
- Minimum target reduction: 20% for manual approvals (`minReviewReduction`), 10% for the
  other targets (`minObjectiveReduction`), on train and validation. `targetReviewReduction`
  (30% by default) is a displayed goal only — it never decides feasibility.
- Review cost is `1200 × reviews + 200 × denials` cents, i.e. **$12 per manual review and $2
  per automatic denial**; the review-cost target and the reported metrics use the same
  assumption.
- Returns candidate config, train/validation/full metrics, the target, measure, caps, the
  per-split target values and reductions, diffs, flips, feasibility and budget. The score is
  normalized to the baseline target (baseline 100, lower is better); review mode keeps the
  review-rate score it has always reported.
- Accepting creates exactly one draft; activation is a separate explicit step; no `Run` record.
- Hard wall-clock budget; no retries, no background job.

## Commands

Root commands (from the repository root; they cover every workspace):

```bash
npm run dev             # web dev server (:3000)
npm run build           # production build: web + ledger + simopt
npm run start           # web production server (:3000)
npm run dev:ledger      # ledger dev server (:4010)
npm run build:ledger
npm run start:ledger
npm run dev:simopt      # simulator/optimizer dev server (:4020)
npm run build:simopt
npm run start:simopt
npm run lint            # ESLint across every workspace, script, and config
npm run typecheck       # tsc across every workspace
npm run test            # Vitest across every workspace
npm run verify          # lint + tests + production build
npm run e2e             # golden path against the running stack (BASE_URL, default :3000)
npm run db:generate     # ledger, control, and (rollback-only) analytics Prisma clients
npm run db:migrate      # the ledger and control runtime chains
npm run db:seed         # ledger seed (same as db:seed:ledger)
npm run db:seed:simopt  # baseline policy; after db:seed:ledger and a drain
npm run clickhouse:bootstrap  # create/verify the ClickHouse database + feature and ingest-state tables
openspec list --specs
openspec validate --all
```

Per-store commands, each delegating to the workspace that owns the store:

```bash
npm run db:generate:ledger    npm run db:migrate:ledger    npm run db:seed:ledger
npm run db:generate:control   npm run db:migrate:control
npm run db:generate:analytics npm run db:migrate:analytics   # rollback-only, no runtime store
```

The analytics chain is not part of the runtime: `npm run db:migrate` applies the ledger and control
chains, and `db:migrate:analytics` exists only for the rollback path
(`docs/rollback-clickhouse.md`; start a Postgres analytics store explicitly if you use it). Every
command documented here exists in the root, `apps/*`, or
`packages/*` `package.json`. There is no root `prisma/schema.prisma`, no root migrations, no
`prisma.seed` config, and no `db:push`: each schema lives under `prisma/ledger`, `prisma/control`,
and `prisma/analytics`, the ClickHouse schema lives in `apps/simopt/src/clickhouse/ddl.ts` and is
applied by `npm run clickhouse:bootstrap`, and the web app has neither a Prisma dependency nor a
route handler of its own.

## Docs

- `openspec/specs/` — current behavior contract; start here.
- `openspec/changes/` — planned changes and archived baselines; `adopt-clickhouse-analytics` is archived under `openspec/changes/archive/`.
- [`docs/architecture.md`](docs/architecture.md) — current diagrams (containers, deployment, components, ingestion, evaluation, simulation, optimizer, lifecycle, data model) and the API inventory; explanatory, not a contract.
- `docs/demo.md` — current demo script.
- `docs/labels.md` — outcome labels, the risk-engine score, and their assumptions.
- `docs/rollback-clickhouse.md` — returning the analytics store to Postgres, with the verified evidence.
- `docs/decisions.md`, `docs/backlog.md` — decisions and deferred work.
- `docs/research/` — historical research; not authoritative.
- `AGENTS.md` — operating rules for future changes.

## Non-goals

Auth, approval inbox, card-network/virtual cards/PO matching, multi-tenancy, outbox, retries, DLQ, snapshots, Redis, Kafka/RabbitMQ, an aggregate cube, 3M scale, mobile. ClickHouse is the analytics store, not a general-purpose store: policies stay in `db-control` and transactions in `db-ledger`. Ingestion events are not a run lifecycle: no run record, progress, or cancel.
