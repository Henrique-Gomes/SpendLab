# SpendLab

Corporate spending policy manager: versioned policies, a deterministic simulator, and a guarded optimizer over seeded transaction history.

Topology: three deployables — a Next.js UI (`apps/web`), a ledger service (`apps/ledger`), and a simulator/optimizer service (`apps/simopt`) — over four Postgres stores. Simulation and optimization are synchronous and stateless. Transaction ingestion is a fire-and-forget event stream: loss is accepted, duplicate deliveries collapse, and lag is visible.

> **Status.** The split is implemented through phase 6 and task 7.1: three deployables (`apps/web`, `apps/ledger`, `apps/simopt`), four Postgres stores, the multi-target Dockerfile, and the eight-service Compose stack exist, and `scripts/e2e.ts` runs the golden path against the composed stack — health through the proxy, the orchestrated reset with its synchronous drain, the baseline replay, the default optimizer, accept/compare/draft replay, the activation contract, and a final reset that restores the seeded baseline policy. Remaining in the change: the seed-parity and demo-number audit (7.2), the determinism and loss audit (7.3), and the final validate/lint/test/build run before archiving (7.4). `apps/web` is UI-only: no Prisma dependency, no `app/api/**` route handlers, and no seed or backend logic — every read goes to the services over HTTP and every client `/api/*` call is proxied by the rewrites.
>
> **ClickHouse phase 1.** `openspec/changes/adopt-clickhouse-analytics` has started: Compose runs a `clickhouse` service (host `8123`, named volume, healthcheck), `init` bootstraps the `policy_feature_rows` table idempotently, and simopt initializes a ClickHouse client and reports it in `/health`. **The consumer and every read still use the `db-analytics` Postgres store**; the swap is phase 2, and `db-analytics` is removed only after parity (phase 3).

## Topology

| Deployable | Role | Stores / ports |
| --- | --- | --- |
| `apps/web` | Next.js UI only. No Prisma and no domain imports. `next.config.ts` rewrites `/api/*` to simopt and `/ledger/*` to the ledger; server components fetch the services instead of a database. | web on host `3000` |
| `apps/ledger` | Fastify service: `POST /transactions`, deterministic seed loader, `TransactionCreated` v1 publisher, health, and reset. | own `db-ledger` on host `5433`; internal service port |
| `apps/simopt` | Fastify service: ingestion consumer, ingest watermark and lag, policy and policy-version API, synchronous simulation, evaluation, and optimization, drain, and reset. | own `db-control` on host `5435` and `db-analytics` on host `5436`; connects to `db-queue` on host `5434`; internal service port |
| `init` | One-shot: applies the three Prisma migration chains (ledger, control, analytics) and seeds through the ledger ingest path. `web` never migrates or seeds. | — |

`db-queue` is a dedicated Postgres instance holding only the `pgboss` schema; it is transport for `TransactionCreated` events and has no product tables.

Packages and schemas:

- `packages/domain` and `packages/optimizer` receive the pure code unchanged; npm workspaces connect the packages to the apps.
- `prisma/ledger`, `prisma/control`, and `prisma/analytics` hold the three schemas and migration chains. `db-queue` is managed by pg-boss, not Prisma.

## Ingestion

- The ledger commits a transaction batch, then publishes one `TransactionCreated` v1 event per transaction to `db-queue`. A publish failure does not roll back the commit or fail the request.
- There is no outbox, relay, automatic retry, dead-letter queue, or backoff. Loss is accepted and leaves a permanent gap until a reset.
- The simopt consumer processes ordered micro-batches and upserts one `PolicyFeatureRow` per `transactionId`, so duplicate deliveries leave one row. Unknown schema versions and invalid payloads are dropped without failing the process.
- Simopt reports the last processed event time, processed count, feature-row count, and lag against the ledger totals in health and data-summary responses. Lag is zero once the pipeline is caught up.
- `POST /admin/drain` processes everything currently queued and returns the processed count: a deterministic readiness seam, not a job lifecycle. There is no run id, progress endpoint, status URL, or cancel.
- Reset is orchestrated across the two services: purge queued events, truncate the analytics rows, delete every non-baseline policy version and restore `pv_baseline`, truncate and reseed the ledger, republish, and drain.

## Run

Docker (four Postgres stores + the ClickHouse analytics target, one-shot migrations + bootstrap + seed + drain + baseline, then the three deployables):

```bash
docker compose up --build
# http://localhost:3000
```

Compose runs `db-ledger` (host 5433), `db-queue` (5434), `db-control` (5435), `db-analytics` (5436),
`clickhouse` (8123, the phase-1 analytics target), `init`, `ledger`, `simopt` (neither service
publishes a host port; both are reached through web's rewrites only), and `web` (3000). `init` applies
the three migration chains, bootstraps the ClickHouse database and table, seeds the ledger through
its ingest path, waits for simopt's health, drains the queue to zero lag, and seeds the baseline
policy; `web` starts only after `init` exits 0 and both services are healthy. A clean init takes
about three to four minutes; `docker compose logs -f init` follows it. The web image bakes
`SIMOPT_URL=http://simopt:4020` and `LEDGER_URL=http://ledger:4010` into the Next rewrites at build
time (Compose passes both as build args) and sets the same values as runtime env for the server
components.

Local development (stores in Docker, the three deployables on the host):

```bash
cp .env.example .env       # reference values; the services do not read this file
set -a; . ./.env; set +a   # export the store URLs and both service URLs
docker compose up -d db-ledger db-queue db-control db-analytics clickhouse
npm install --include=dev
npm run clickhouse:bootstrap  # ClickHouse database + policy_feature_rows (idempotent)
npm run db:generate        # the ledger, control, and analytics Prisma clients
npm run db:migrate         # the three migration chains
npm run db:seed:ledger     # 30,010 deterministic rows, one event each
npm run dev:ledger         # terminal 1: :4010
npm run dev:simopt         # terminal 2: :4020
curl -fsS -X POST http://127.0.0.1:4020/admin/drain   # drain to lag 0
npm run db:seed:simopt     # baseline policy from the drained rows
npm run dev                # terminal 3: web on :3000
```

The seed order is fixed — `db:seed:ledger` → drain (`POST /admin/drain`) → `db:seed:simopt` —
because the baseline policy's stored metrics are computed from the drained analytics rows.
`npm run db:seed` is the ledger step only. Root commands cover every workspace: `db:migrate` and the
`db:*` commands delegate to the owning workspace, and `build`, `typecheck`, `lint`, `test`, and
`verify` run across all of them. The web app owns no schema: `apps/web` has no Prisma dependency and
its client `/api/*` calls are proxied by `next.config.ts` to simopt.

Reset the sandbox from `/data` or `POST /api/data/reset`. Reset purges queued events, truncates the
analytics rows, deletes every policy version except `pv_baseline` (restoring it as the active
version), truncates and reseeds the ledger through the ingest path, republishes one event per
transaction, and drains them synchronously — about two minutes for the 30,010-row seed outside
containers and two to three minutes in the Compose stack, with no progress endpoint and no cancel. Drafts and activations are lost; the seeded dataset and the seeded
baseline policy come back.

Compose starts all nine services. One deviation from the pre-split wording: `ledger` and `simopt`
must be running before `init` finishes, because `init` calls simopt's `POST /admin/drain`; both boot
against the stores (answering 503 until the migrations land) and are healthy before `web` is allowed
to start.

## ClickHouse analytics store (phase 1)

The target analytics store is ClickHouse. This phase adds the store, the schema, the client, and the
bootstrap; it deliberately does **not** move the consumer or the reads:

| Piece | What exists now |
| --- | --- |
| Service | Compose `clickhouse`, image `clickhouse/clickhouse-server:26.8.62.8-alpine`, HTTP interface on host `8123`, named volume `clickhouse-data`, healthcheck `clickhouse-client … --query "SELECT 1"` |
| Credentials | development defaults `spendlab` / `spendlab`, database `spendlab` (same convention as the Postgres stores; see `.env.example`) |
| Table | `spendlab.policy_feature_rows`: `ReplacingMergeTree` ordered by `(feature_version, transaction_id)`, `DateTime64(3, 'UTC')` timestamps, integer cents (`Int64`), `LowCardinality(String)` label columns, `Bool`/`UInt32` flags and counts, `Float64` z-score, and `created_at DateTime64(3, 'UTC') DEFAULT now64(3)` |
| Client | `apps/simopt/src/clickhouse/` — `@clickhouse/client` connection (lazy, so a dead store never blocks boot), a `SELECT 1` health probe reported as `clickhouse` in `GET /health`, and a typed `FeatureRowInput` ↔ snake_case mapper |
| Bootstrap | `npm run clickhouse:bootstrap`: `CREATE DATABASE IF NOT EXISTS` + `CREATE TABLE IF NOT EXISTS`, then verifies engine, sort key, and column types. Idempotent — a second run creates nothing and exits 0. `init` runs it after the Prisma migrations |
| Not yet | The ingestion consumer still writes `db-analytics` Postgres and simulation/optimization still read it (phase 2). `db-analytics` and its volume stay until the parity/removal phase (3.3) |

The table is derived and rebuildable: it holds no snapshot, dataset version, or backup artifact. If
the layout drifts, the bootstrap fails with the exact mismatch instead of adopting it; drop the
(empty in this phase) table, re-run the bootstrap, and drain the ledger to rebuild.

```bash
export CLICKHOUSE_URL=http://127.0.0.1:8123 CLICKHOUSE_DATABASE=spendlab \
       CLICKHOUSE_USER=spendlab CLICKHOUSE_PASSWORD=spendlab
npm run clickhouse:bootstrap   # safe to run any number of times
```

## Demo flow

1. Dashboard: baseline review rate, bad approvals, review cost, dataset and pipeline state.
2. Simulator: run the active policy over the analytics feature rows; open any decision to see its checks.
3. Optimizer: select knobs, run the guarded search, inspect the diff and flips.
4. Accept the candidate as a draft from the optimizer.
5. Re-run the simulator with the draft against v1.
6. Activate the draft; the dashboard and simulator default to it.
7. Reset: counts, analytics rows, the fingerprint, and the active `pv_baseline` policy return to the seeded baseline after a drain.

Current seed: 30,010 transactions, 107 employees, 207 merchants, 57.9% baseline review rate, 11.8% bad approvals. The optimizer's default 3-knob run reaches 20.4% review with lower bad approvals and an unchanged deny rate.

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

Next.js 16.5 · React 19 · TypeScript · Fastify · Prisma 6 · Postgres 16 (four stores) · ClickHouse (analytics target) · pg-boss · Tailwind 4 · Vitest · npm workspaces · Docker Compose.

## Data

Store ownership:

| Store | Tables | Purpose |
| --- | --- | --- |
| `db-ledger` | `Transaction`, `Department`, `Employee`, `Merchant`, seed metadata | Transactions and master data; the seed fingerprint is ledger-side |
| `db-queue` | `pgboss` schema | `TransactionCreated` v1 events only |
| `db-control` | `Policy`, `PolicyVersion` | Immutable policy configs, one active version, and optional metrics |
| `db-analytics` | `PolicyFeatureRow`, ingest watermark, dataset metadata | Live flat row per transaction; policy inputs + aggregates + risk-engine score. Still authoritative in phase 1 |
| `clickhouse` | `policy_feature_rows` | Target analytics store for the same derived rows; created and probed in phase 1, written and read in phase 2 |

No dataset snapshots, no `datasetVersion`, no files. Simulators pin `occurredAt <= asOf` and `featureVersion`; labels pin `labelAsOf`. The analytics table is live and derived: it lags the ledger and its row count can be lower when events are lost. There is no decision-history or approval table: decisions are simulation response bodies, approvals are out of scope, and the split deleted the pre-split `TransactionDecision` and `ApprovalRequest` models with the root schema.

## API

The paths and payloads of the pre-split API are unchanged; simopt serves them behind the Next rewrites.

| Endpoint | Owner | Purpose |
| --- | --- | --- |
| `POST /transactions` | ledger | Batch intake; persists, commits, then publishes events |
| `GET /health` | ledger, simopt | Per-service store status; simopt adds dataset metadata, watermark, and lag |
| `POST /admin/reset` | ledger, simopt | Per-service reset steps; internal, orchestrated by the data-screen reset |
| `POST /admin/drain` | simopt | Process queued events; deterministic test seam, not a job lifecycle |
| `GET /api/health` | simopt | DB and dataset status, proxied by web |
| `GET /api/data/summary` | simopt | Counts, baseline summary, label coverage, story sample, pipeline state |
| `POST /api/data/reset` | simopt | Orchestrated sandbox reset across services |
| `GET /api/policies`, `/api/policies/:id` | simopt | Policy versions |
| `POST /api/policies/:id/versions` | simopt | Save a draft (policy editor or optimizer accept) |
| `POST /api/policies/:id/activate` | simopt | Activate a draft; archives the previous active |
| `GET /api/policies/:id/compare?from=&to=` | simopt | Structural diff |
| `POST /api/simulate` | simopt | Full replay; metrics + compact decisions + flips |
| `GET /api/evaluate` | simopt | One transaction's full check list |
| `POST /api/optimize` | simopt | Guarded coordinate hill climb; returns a proposal |

`POST /api/simulate` returns the full 30k decision list (~19 MB) for client paging. Server-side paging is the next scale step.

Label fields in responses:

- Compact decisions and the evaluation detail carry `riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`, and the risk-engine score (`riskScore`, `riskEngineVersion`, `riskScoreAsOf`). `expectedAction` is no longer returned.
- Simulation and optimizer responses report `labelAsOf`, labeled rows, unknown rows, coverage, the ingest watermark, and lag; the data summary and health endpoint report the same metadata plus the calibration bands.

## Optimizer contract

- Deterministic coordinate hill climb over selected knobs.
- Train/validation time split; validation never guides the search.
- Guardrails: bad approvals ≤ +5% relative, false rejections +1pp, deny rate +1pp.
- Returns candidate config, train/validation/full metrics, diffs, flips, feasibility and budget.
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
npm run db:generate     # ledger, control, and analytics Prisma clients
npm run db:migrate      # the three migration chains
npm run db:seed         # ledger seed (same as db:seed:ledger)
npm run db:seed:simopt  # baseline policy; after db:seed:ledger and a drain
npm run clickhouse:bootstrap  # create/verify the ClickHouse database + feature table
openspec list --specs
openspec validate --all
```

Per-store commands, each delegating to the workspace that owns the store:

```bash
npm run db:generate:ledger    npm run db:migrate:ledger    npm run db:seed:ledger
npm run db:generate:control   npm run db:migrate:control
npm run db:generate:analytics npm run db:migrate:analytics
```

Every command documented here exists in the root, `apps/*`, or `packages/*` `package.json` (task
1.4's deferred command check). There is no root `prisma/schema.prisma`, no root migrations, no
`prisma.seed` config, and no `db:push`: each schema lives under `prisma/ledger`, `prisma/control`,
and `prisma/analytics`, and the web app has neither a Prisma dependency nor a route handler of its
own.

## Docs

- `openspec/specs/` — current behavior contract; start here.
- `openspec/changes/` — planned changes and archived baselines; `split-ledger-and-simopt` holds the target topology.
- `docs/demo.md` — current demo script.
- `docs/labels.md` — outcome labels, the risk-engine score, and their assumptions.
- `docs/decisions.md`, `docs/backlog.md` — decisions and deferred work.
- `docs/research/` — historical research; not authoritative.
- `AGENTS.md` — operating rules for future changes.

## Non-goals

Auth, approval inbox, card-network/virtual cards/PO matching, multi-tenancy, outbox, retries, DLQ, snapshots, Redis, Kafka/RabbitMQ, an aggregate cube, 3M scale, mobile. ClickHouse is the separate follow-up `adopt-clickhouse-analytics`, not part of this change. Ingestion events are not a run lifecycle: no run record, progress, or cancel.
