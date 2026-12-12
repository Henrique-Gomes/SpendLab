# SpendLab

Corporate spending policy manager: versioned policies, a deterministic simulator, and a guarded optimizer over seeded transaction history.

Target topology: three deployables — a Next.js UI (`apps/web`), a ledger service (`apps/ledger`), and a simulator/optimizer service (`apps/simopt`) — over four Postgres stores. Simulation and optimization are synchronous and stateless. Transaction ingestion is a fire-and-forget event stream: loss is accepted, duplicate deliveries collapse, and lag is visible.

> **Status.** This topology is the target of the active `split-ledger-and-simopt` change. The workspace, services, schemas, multi-target Dockerfile, and eight-service Compose stack exist (phase 6); `scripts/e2e.ts` still describes the pre-split golden path (phase 7.1). `apps/web` is UI-only as of task 5.4: no Prisma dependency, no `app/api/**` route handlers, and no seed or backend logic — every read goes to the services over HTTP and every client `/api/*` call is proxied by the rewrites. Task 1.4's check that every documented command matches `package.json` is pending.

## Topology (target)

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

## Ingestion (target)

- The ledger commits a transaction batch, then publishes one `TransactionCreated` v1 event per transaction to `db-queue`. A publish failure does not roll back the commit or fail the request.
- There is no outbox, relay, automatic retry, dead-letter queue, or backoff. Loss is accepted and leaves a permanent gap until a reset.
- The simopt consumer processes ordered micro-batches and upserts one `PolicyFeatureRow` per `transactionId`, so duplicate deliveries leave one row. Unknown schema versions and invalid payloads are dropped without failing the process.
- Simopt reports the last processed event time, processed count, feature-row count, and lag against the ledger totals in health and data-summary responses. Lag is zero once the pipeline is caught up.
- `POST /admin/drain` processes everything currently queued and returns the processed count: a deterministic readiness seam, not a job lifecycle. There is no run id, progress endpoint, status URL, or cancel.
- Reset is orchestrated across the two services: purge queued events, truncate the analytics rows and control-store drafts, truncate and reseed the ledger, republish, and drain.

## Run

> The commands below match the root and workspace `package.json`; the task 1.4 command check and the deployment-doc pass (task 6.3, including the four URLs in `.env.example`) are still pending.

Docker (four stores, one-shot migrations + seed + drain + baseline, then the three deployables):

```bash
docker compose up --build
# http://localhost:3000
```

Compose runs `db-ledger` (host 5433), `db-queue` (5434), `db-control` (5435), `db-analytics` (5436),
`init`, `ledger`, `simopt` (neither service publishes a host port; both are reached through web's
rewrites only), and `web` (3000). `init` applies the three migration chains, seeds the ledger through its
ingest path, waits for simopt's health, drains the queue to zero lag, and seeds the baseline policy;
`web` starts only after `init` exits 0 and both services are healthy. The web image bakes
`SIMOPT_URL=http://simopt:4020` and `LEDGER_URL=http://ledger:4010` into the Next rewrites at build time
(Compose passes both as build args) and sets the same values as runtime env for the server components.

Local development:

```bash
cp .env.example .env
docker compose up -d db-ledger db-queue db-control db-analytics
npm install --include=dev
npm run db:generate
npm run db:migrate
npm run db:seed
npm run dev
```

`db:migrate` applies the ledger, control, and analytics migration chains and `db:seed` loads the
deterministic 30,010-row dataset through the ledger ingest path. The baseline policy seed is separate and
runs **after** a drain, because it computes the baseline metrics from the drained analytics rows:
`db:seed:ledger` → drain (`POST /admin/drain`) → `db:seed:simopt`. Until task 6.3 adds them to
`.env.example`, export `LEDGER_DATABASE_URL`, `QUEUE_DATABASE_URL`, `CONTROL_DATABASE_URL`, and
`ANALYTICS_DATABASE_URL` yourself. The web app owns no schema: `apps/web` has no Prisma dependency and its
client `/api/*` calls are proxied by `next.config.ts` to simopt.

Reset the sandbox from `/data` or `POST /api/data/reset`. Reset truncates and reseeds the current database; drafts and any activation are lost.

Compose starts all eight services. One deviation from the pre-split wording: `ledger` and `simopt` must be running before `init` finishes, because `init` calls simopt's `POST /admin/drain`; both boot against the stores (answering 503 until the migrations land) and are healthy before `web` is allowed to start.

## Demo flow

1. Dashboard: baseline review rate, bad approvals, review cost, dataset and pipeline state.
2. Simulator: run the active policy over the analytics feature rows; open any decision to see its checks.
3. Optimizer: select knobs, run the guarded search, inspect the diff and flips.
4. Accept the candidate as a draft from the optimizer.
5. Re-run the simulator with the draft against v1.
6. Activate the draft; the dashboard and simulator default to it.
7. Reset: counts, analytics rows, and the fingerprint return to the seeded baseline after a drain.

Current seed: 30,010 transactions, 107 employees, 207 merchants, 57.9% baseline review rate, 11.8% bad approvals. The optimizer's default 3-knob run reaches 20.4% review with lower bad approvals and an unchanged deny rate.

## Labels and the risk score

Transactions are not judged against a stored oracle. The seed writes append-only `OutcomeEvent`
rows and labels are derived as of a label date with a 90-day maturation window:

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

Next.js 16.5 · React 19 · TypeScript · Fastify · Prisma 6 · Postgres 16 (four stores) · pg-boss · Tailwind 4 · Vitest · npm workspaces · Docker Compose.

## Data

Target store ownership:

| Store | Tables | Purpose |
| --- | --- | --- |
| `db-ledger` | `Transaction`, `Department`, `Employee`, `Merchant`, seed metadata | Transactions and master data; the seed fingerprint is ledger-side |
| `db-queue` | `pgboss` schema | `TransactionCreated` v1 events only |
| `db-control` | `Policy`, `PolicyVersion`, `OutcomeEvent` | Immutable policy configs, one active version, optional metrics, and outcome-label records |
| `db-analytics` | `PolicyFeatureRow`, ingest watermark, dataset metadata | Live flat row per transaction; policy inputs + aggregates + risk-engine score |

No dataset snapshots, no `datasetVersion`, no files. Simulators pin `occurredAt <= asOf` and `featureVersion`; labels pin `labelAsOf`. The analytics table is live and derived: it lags the ledger and its row count can be lower when events are lost. `TransactionDecision` and `ApprovalRequest` remain schema-only: no service writes decision history or approval requests.

## API

Target owners after the split; existing paths and payloads stay unchanged and are served by simopt behind the Next rewrites.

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

Current root commands (they match the root `package.json`):

```bash
npm run verify          # lint + tests + production build
npm run e2e             # reset → simulate → optimize → accept → compare → simulate → activate → reset
npm run db:generate     # generate the ledger, control, and analytics Prisma clients
npm run db:migrate      # apply the ledger, control, and analytics migration chains
npm run db:seed         # deterministic 30,010-row seed through the ledger ingest path
npm run db:seed:simopt  # baseline policy seed; run after the ledger seed and a drain
openspec list --specs
openspec validate --all
```

There is no root `prisma/schema.prisma`, no root migrations, no `prisma.seed` config, and no `db:push`
after task 5.4; each schema lives under `prisma/ledger`, `prisma/control`, and `prisma/analytics`, and the
web app has neither a Prisma dependency nor a route handler of its own.

Remaining for the split: `e2e` performs the orchestrated reset and an explicit drain before its
assertions (phase 7). Task 1.4's command check against the workspace `package.json` files and task 6.3's
deployment docs (`.env.example` with the four database URLs) are still pending.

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
