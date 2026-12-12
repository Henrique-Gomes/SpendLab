# Architecture

How the system is put together today: the deployables, the stores, the code boundaries, the flows,
and the API surface. The page is **explanatory, not a contract**. `openspec/specs/` is the behavior
contract, the Prisma schemas and the ClickHouse DDL are the schema contract, and the route modules are
the API. Every diagram names its source; when a spec, schema, route, or Compose service changes, the
affected diagram and the inventory below change in the same commit.

## How to read the status of a diagram

| Label | Meaning |
| --- | --- |
| **Current** | Running code in this repository, described by `openspec/specs/`. The default for this page. |
| **Historical** | A layout that ran in an earlier commit and no longer runs. Linked to its archived change. |
| **Future** | An option that is not built. Tracked in [`backlog.md`](backlog.md); never drawn as a topology. |

Both topology changes have landed and been archived: `split-ledger-and-simopt` and
`adopt-clickhouse-analytics` live under [`../openspec/changes/archive/`](../openspec/changes/archive).
What an earlier draft of this page called "planned" is the current system.

## Current: system context and containers

Seven containers plus one one-shot job. The browser only ever talks to `web`; `web` is UI-only and
proxies to the two services; each service owns its stores, and `db-queue` is transport that the ledger
writes and simopt reads.

```mermaid
flowchart LR
    subgraph actors["Actors"]
        BROWSER(["Browser<br/>server and client components"])
        OPERATOR(["Operator<br/>docker compose, npm run e2e"])
    end

    subgraph stack["Current runtime - Docker Compose, 8 services"]
        WEB["web<br/>Next.js 16 App Router<br/>UI only, no Prisma<br/>host port 3000"]
        LEDGER["ledger<br/>Fastify<br/>intake, seed, publisher, health, reset<br/>internal port 4010"]
        SIMOPT["simopt<br/>Fastify<br/>ingestion consumer and policy lab API<br/>internal port 4020"]
        INIT["init<br/>one-shot<br/>migrate, ClickHouse bootstrap, seed, drain, baseline"]
        DBLEDGER[("db-ledger<br/>Postgres 16<br/>host port 5433")]
        DBQUEUE[("db-queue<br/>Postgres 16<br/>pgboss schema only<br/>host port 5434")]
        DBCTRL[("db-control<br/>Postgres 16<br/>host port 5435")]
        CH[("clickhouse<br/>ClickHouse 26.8<br/>policy_feature_rows and ingest_state<br/>host port 8123")]
    end

    BROWSER -->|"same-origin /api/* and /ledger/*"| WEB
    OPERATOR -->|"compose up, e2e through :3000"| WEB

    WEB -->|"rewrite /api/* to simopt /api/*"| SIMOPT
    WEB -->|"rewrite /ledger/* to the ledger routes"| LEDGER

    LEDGER -->|"owns: Transaction, Department, Employee, Merchant, LedgerMeta"| DBLEDGER
    LEDGER -->|"publishes TransactionCreated v1 after commit"| DBQUEUE
    SIMOPT -->|"consumes ordered micro-batches"| DBQUEUE
    SIMOPT -->|"owns: Policy, PolicyVersion"| DBCTRL
    SIMOPT -->|"writes feature rows and watermark, every read uses FINAL"| CH
    SIMOPT -->|"peer read: ledger totals for lag"| LEDGER

    INIT -->|"ledger and control migration chains"| DBLEDGER
    INIT -->|"control migration chain"| DBCTRL
    INIT -->|"bootstrap policy_feature_rows and ingest_state"| CH
    INIT -->|"runs the ledger and baseline seeds, waits for health, POST /admin/drain"| SIMOPT
```

Sources: [`docker-compose.yml`](../docker-compose.yml), [`apps/ledger/src/server.ts`](../apps/ledger/src/server.ts),
[`apps/simopt/src/server.ts`](../apps/simopt/src/server.ts), [`apps/web/next.config.ts`](../apps/web/next.config.ts),
[`AGENTS.md`](../AGENTS.md), and the `platform-operations` spec
([`../openspec/specs/platform-operations/spec.md`](../openspec/specs/platform-operations/spec.md)).

Ownership rules that the diagram encodes, and that the specs enforce:

- One owner per store. The ledger never reads `db-control` or ClickHouse; simopt never reads
  `db-ledger`; the web app has no database access at all.
- `db-queue` holds only the `pgboss` schema. It is transport, not a product store.
- The ledger is a **peer** of simopt, not a store of simopt: simopt calls its `GET /health` (lag) and
  `POST /admin/reset` (orchestrated reset) over HTTP at `LEDGER_URL`.

## Current: local deployment

Eight Compose services, five named volumes, four `Dockerfile` build targets. `ledger` and `simopt`
publish no host ports; they are reachable only through the web rewrites on `:3000`.

```mermaid
flowchart TB
    subgraph host["Host machine - one Compose project, eight services"]
        DBL[("db-ledger<br/>Postgres 16<br/>host port 5433")]
        DBQ[("db-queue<br/>Postgres 16, pgboss only<br/>host port 5434")]
        DBC[("db-control<br/>Postgres 16<br/>host port 5435")]
        CH[("clickhouse<br/>ClickHouse 26.8<br/>host port 8123")]

        LEDGER["ledger<br/>image target ledger<br/>internal port 4010, no host port"]
        SIMOPT["simopt<br/>image target simopt<br/>internal port 4020, no host port"]
        INIT["init<br/>image target init<br/>one-shot, exits 0"]
        WEB["web<br/>image target web<br/>host port 3000"]
    end

    subgraph vols["Named volumes"]
        V1["ledger-data"]
        V2["queue-data"]
        V3["control-data"]
        V4["clickhouse-data"]
        V5["analytics-data<br/>declared, mounted by no service<br/>rollback path only"]
    end

    V1 --- DBL
    V2 --- DBQ
    V3 --- DBC
    V4 --- CH

    DBL -->|"healthy"| LEDGER
    DBQ -->|"healthy"| LEDGER
    DBC -->|"healthy"| SIMOPT
    DBQ -->|"healthy"| SIMOPT
    CH -->|"healthy"| SIMOPT
    LEDGER -->|"started"| SIMOPT

    DBL -->|"migrate, then seed"| INIT
    DBC -->|"migrate, then baseline policy"| INIT
    CH -->|"bootstrap tables"| INIT
    INIT -->|"wait for health, POST /admin/drain"| SIMOPT

    INIT -->|"completed successfully"| WEB
    LEDGER -->|"healthy"| WEB
    SIMOPT -->|"healthy"| WEB
    WEB -->|"rewrite /api/*"| SIMOPT
    WEB -->|"rewrite /ledger/*"| LEDGER
```

**Start order** (from `depends_on` and the healthchecks): the four stores become healthy → `ledger`
and `simopt` start (they answer `503` until the migrations land, and their healthchecks tolerate a
180 s start period) → `init` applies the ledger and control Prisma chains, bootstraps ClickHouse,
runs the ledger seed, waits for simopt health, drains to lag 0, and seeds the baseline policy → `web`
starts once `init` exited 0 and both services are healthy. `init` calling simopt's drain is why the
services run before init finishes; the pre-split "init exits before services serve" wording no longer
holds.

| Service | Image / target | Published port | Depends on | Notes |
| --- | --- | --- | --- | --- |
| `db-ledger` | `postgres:16-alpine` | `5433` → `5432` | — | volume `ledger-data` |
| `db-queue` | `postgres:16-alpine` | `5434` → `5432` | — | volume `queue-data`, database `spendlab_queue`, `pgboss` only |
| `db-control` | `postgres:16-alpine` | `5435` → `5432` | — | volume `control-data` |
| `clickhouse` | `clickhouse/clickhouse-server:26.8.62.8-alpine` | `8123` | — | volume `clickhouse-data`, healthcheck runs an authenticated `SELECT 1` |
| `ledger` | target `ledger` | none (`4010` internal) | `db-ledger`, `db-queue` | owns `db-ledger`, publishes to `db-queue` |
| `simopt` | target `simopt` | none (`4020` internal) | `db-control`, `db-queue`, `clickhouse`, `ledger` started | owns `db-control` and ClickHouse |
| `init` | target `init` | none | the four stores | `restart: "no"`, exits 0 |
| `web` | target `web` | `3000` | `init` completed, `ledger` and `simopt` healthy | healthcheck hits `/api/health`, which proves the proxy hop too |

| Dockerfile target | Ships | Used by |
| --- | --- | --- |
| `web` | Next standalone output (`apps/web/.next/standalone`) plus the static and public trees | Compose `web` |
| `ledger` | `apps/ledger/dist/server.js`, its generated Prisma client, the `#prisma` import aliases, and the runtime externals (`fastify`, `pg`, `pg-boss`) | Compose `ledger` |
| `simopt` | `apps/simopt/dist/server.js`, both generated clients, the `#prisma/*` aliases, and the runtime externals (`fastify`, `pg`, `pg-boss`, `zod`, `@clickhouse/client`) | Compose `simopt` |
| `init` | The Prisma CLI, the seeds, the ClickHouse bootstrap, `tsx`, `curl`, and `@clickhouse/client` | Compose `init` |

All four come from one shared build stage (`deps` → `base` → `build`), so the Next build and the two
esbuild bundles share one dependency install. The web rewrites are compiled into the Next build:
`SIMOPT_URL` and `LEDGER_URL` are Compose build args **and** runtime env, because the build needs them
for `routes-manifest.json` and the server components read them per request.

`analytics-data` is still declared in Compose but **no service mounts it**: `prisma/analytics` and the
volume exist only for the verified rollback described in [`rollback-clickhouse.md`](rollback-clickhouse.md).
`docker compose up` neither creates nor starts anything for it.

Sources: [`docker-compose.yml`](../docker-compose.yml), [`Dockerfile`](../Dockerfile),
[`scripts/docker-init.sh`](../scripts/docker-init.sh).

## Current: code and components

```mermaid
flowchart TB
    subgraph WEBP["apps/web - Next.js 16 App Router, UI only, no Prisma, no domain imports"]
        PAGES["Pages<br/>/ dashboard, /data, /policies, /policies/[id],<br/>/policies/[id]/v/[version], /policies/[id]/compare,<br/>/simulator, /simulator/one, /optimizer"]
        COMPONENTS["Components<br/>policy editor with version metadata, activate, simulator client,<br/>single-transaction builder, optimizer client,<br/>decision table and checks, pipeline panel,<br/>calibration panel, metrics diff, reset"]
        REWRITES["next.config.ts rewrites<br/>/api/health to simopt /health<br/>/api/* to simopt /api/*<br/>/ledger/* to the ledger routes"]
        HELPERS["src/lib/services<br/>simopt and ledger fetch helpers, no-store"]
    end

    subgraph LEDGERP["apps/ledger - Fastify, owns db-ledger"]
        L_ROUTES["transactions/routes.ts and service.ts<br/>validate, atomic commit, then publish"]
        L_SEED["seed/dataset.ts and seed/seed.ts<br/>mulberry32, 30,010 rows, ledger fingerprint"]
        L_EVENTS["events/transaction-created.ts and publisher.ts<br/>TransactionCreated v1 through pg-boss"]
        L_ADMIN["health/routes.ts and admin/reset.ts"]
    end

    subgraph SIMOPTP["apps/simopt - Fastify, owns db-control and ClickHouse"]
        S_CONSUMER["ingest/consumer.ts<br/>ordered micro-batches, 100 jobs per poll"]
        S_PIPELINE["ingest/feature-pipeline.ts and clickhouse-store.ts<br/>recompute windows, insert 5,000 rows per chunk"]
        S_CLICKHOUSE["clickhouse/<br/>client, ddl, bootstrap, mapper, executor"]
        S_POLICIES["policies/routes.ts and service.ts<br/>versions, version metadata, activate, compare"]
        S_SIM["sim/routes.ts, simulate.ts, hypothetical.ts<br/>simulate, evaluate, optimize"]
        S_OPTIMIZER["@spendlab/optimizer search<br/>coordinate hill climb"]
        S_DATA["data/routes.ts with analytics/stats.ts and pipeline/state.ts"]
        S_HEALTH["health/routes.ts"]
        S_ADMIN["admin/<br/>drain, reset, queue purge, control reset, analytics truncate"]
    end

    subgraph PKGS["packages - pure, no framework, no I/O"]
        DOMAIN["@spendlab/domain<br/>policy, policy-lifecycle, evaluator, metrics, diff,<br/>labels, outcomes, risk-engine, calibration, features, hash"]
        OPTIMIZER["@spendlab/optimizer<br/>knobs, search"]
    end

    DBLEDGER[("db-ledger")]
    DBQUEUE[("db-queue")]
    DBCTRL[("db-control")]
    CH[("ClickHouse")]

    PAGES --> HELPERS
    COMPONENTS --> REWRITES
    HELPERS -->|"server-side reads"| S_DATA
    HELPERS -->|"server-side reads"| S_POLICIES
    HELPERS -->|"ledger totals"| L_ADMIN

    REWRITES -->|"proxied product API"| S_SIM
    REWRITES -->|"proxied product API"| S_POLICIES
    REWRITES -->|"proxied product API"| S_DATA
    REWRITES -->|"proxied product API"| S_HEALTH
    REWRITES -->|"proxied product API"| S_ADMIN
    REWRITES -->|"proxied ledger API"| L_ROUTES
    REWRITES -->|"proxied ledger API"| L_ADMIN

    L_ROUTES -->|"Prisma write"| DBLEDGER
    L_ROUTES --> L_EVENTS
    L_SEED -->|"same ingest service as the route"| L_ROUTES
    L_EVENTS -->|"pg-boss publish"| DBQUEUE
    L_ADMIN --> DBLEDGER
    L_ADMIN --> DBQUEUE

    S_CONSUMER -->|"pg-boss fetch and complete"| DBQUEUE
    S_CONSUMER --> S_PIPELINE
    S_PIPELINE --> S_CLICKHOUSE
    S_CLICKHOUSE --> CH
    S_POLICIES -->|"Prisma read and write"| DBCTRL
    S_POLICIES -->|"stored metrics on save"| S_CLICKHOUSE
    S_SIM -->|"version configs"| S_POLICIES
    S_SIM -->|"feature rows with FINAL"| S_CLICKHOUSE
    S_SIM --> S_OPTIMIZER
    S_DATA -->|"totals, watermark, labels"| S_CLICKHOUSE
    S_DATA -->|"active policy"| DBCTRL
    S_HEALTH -->|"probe"| DBCTRL
    S_HEALTH -->|"probe and stats"| S_CLICKHOUSE
    S_HEALTH -->|"probe"| DBQUEUE
    S_ADMIN -->|"truncate"| S_CLICKHOUSE
    S_ADMIN -->|"purge"| DBQUEUE
    S_ADMIN -->|"restore baseline"| DBCTRL
    S_ADMIN -.->|"POST /admin/reset over HTTP"| L_ADMIN

    S_SIM --> DOMAIN
    S_POLICIES --> DOMAIN
    L_SEED --> DOMAIN
    S_OPTIMIZER --> OPTIMIZER
```

Two boundaries are worth naming because they are easy to violate:

- `apps/web` imports **no Prisma and no domain code**. Server components use
  [`apps/web/src/lib/services/`](../apps/web/src/lib/services/index.ts); client components call
  same-origin `/api/*` and `/ledger/*` and let the rewrites route the request.
- The API surface lives in `apps/simopt/src/{sim,policies,data,health,admin}/routes.ts` and
  `apps/ledger/src/{transactions,health,admin}/routes.ts`. Nothing else serves HTTP.

Sources: [`AGENTS.md`](../AGENTS.md) map, [`apps/web/src`](../apps/web/src),
[`apps/ledger/src`](../apps/ledger/src), [`apps/simopt/src`](../apps/simopt/src),
[`packages/domain/src`](../packages/domain/src), [`packages/optimizer/src`](../packages/optimizer/src).

## Current: ingestion data flow (ledger → pg-boss → consumer → ClickHouse)

The seam is *commit, then publish*: the ledger commits a batch in one Postgres transaction and only
then publishes one `TransactionCreated` v1 event per committed row. A publish failure does not fail
the request and the loss is accepted — there is no outbox, relay, retry, or dead-letter queue. The
consumer is idempotent by `(feature_version, transaction_id)` and every read uses `FINAL`, so a
redelivery collapses instead of double-counting.

```mermaid
sequenceDiagram
    autonumber
    participant SRC as Ledger seed or POST /transactions
    participant L as ledger
    participant PG as db-ledger
    participant Q as db-queue (pg-boss)
    participant C as simopt consumer
    participant CH as ClickHouse
    participant R as simopt reads
    participant LH as ledger GET /health

    SRC->>L: batch of transactions
    L->>L: validate the batch
    L->>PG: atomic commit (one transaction)
    PG-->>L: committed rows
    L->>Q: publish one TransactionCreated v1 event per row
    Note over L,Q: after the commit. A publish failure is logged, the request still answers 201, and the event is lost. No outbox, retry, DLQ, or backoff.
    L-->>SRC: 201 accepted with per-row rejects

    loop poll every 1 s while events remain
        C->>Q: fetch an ordered micro-batch (up to 100 jobs)
        C->>C: order by occurredAt, then transactionId
        C->>CH: read the persisted rows for the touched feature versions (FINAL)
        C->>C: overlay the batch and recompute spend, velocity, duplicate and z-score windows
        C->>CH: INSERT policy_feature_rows in 5,000-row chunks
        C->>CH: write the ingest_state watermark last
        C->>Q: complete the jobs
    end

    R->>CH: SELECT ... FINAL (simulate, optimize, GET /api/evaluate, data summary, health)
    R->>LH: GET /health totals
    R->>R: lag = max(0, ledger transactions - feature rows)
    Note over CH,R: an unreachable ledger reports status unknown with lag null, so a peer outage never restarts simopt. The watermark names the state a response was computed from.
```

Operational consequences, all specified in [`ledger-ingestion`](../openspec/specs/ledger-ingestion/spec.md)
and [`clickhouse-analytics`](../openspec/specs/clickhouse-analytics/spec.md):

- A lost event leaves a **permanent** gap and shows up as lag; only a reset or a re-drain closes it.
- The watermark is written last, so a crash mid-batch can leave rows newer than the watermark. The
  specs define determinism against the `FINAL` row set and require the response to report the
  watermark instead of hiding the gap.
- `POST /admin/drain` is the deterministic readiness seam: it processes everything queued and returns
  the count and lag. It is not a job lifecycle — no run id, progress, status, or cancel.

Sources: [`apps/ledger/src/events`](../apps/ledger/src/events),
[`apps/simopt/src/ingest/consumer.ts`](../apps/simopt/src/ingest/consumer.ts),
[`apps/simopt/src/ingest/clickhouse-store.ts`](../apps/simopt/src/ingest/clickhouse-store.ts),
[`apps/simopt/src/pipeline/state.ts`](../apps/simopt/src/pipeline/state.ts),
[`apps/simopt/src/clickhouse/ddl.ts`](../apps/simopt/src/clickhouse/ddl.ts).

## Current: evaluation flow

One pure function, twelve checks, three severities, no labels and no risk score. The evaluator reads a
`PolicyContext` and a `PolicyConfig` and returns the action, the primary reason, the matched and
suppressed hits, every check, and the review tier.

```mermaid
flowchart TB
    CTX["PolicyContext<br/>amount, occurrence time, employee/department,<br/>merchant, spend aggregates, velocity,<br/>duplicate count, z-score, flags"]
    CFG["PolicyConfig<br/>limits, category lists, rule toggles and thresholds,<br/>approved-vendor bypass"]

    subgraph LIMITS["1. Limits - four checks"]
        L1{"actual > cap?"}
        L2{"actual >= cap x (1 - nearCapPct)?"}
        OK1["allow-level check"]
        RV1["review hit"]
        DN1["deny hit"]
    end

    subgraph BLOCKED["2. Blocked category"]
        B1{"merchant category in blocked list?"}
        DN2["deny hit"]
        OK2["allow-level check"]
    end

    subgraph RULES["3. Review rules - seven checks"]
        R_AFTER["after hours<br/>hour < 7 or hour >= 20"]
        R_WEEK["weekend"]
        R_FOREIGN["foreign merchant<br/>country mismatch"]
        R_NEW["new merchant"]
        R_VEL["velocity<br/>24h or 7d count at threshold"]
        R_DUP["duplicate<br/>48h count at threshold"]
        R_OUT["amount outlier<br/>absolute z-score at threshold"]
    end

    BYPASS{"4. Approved-vendor bypass<br/>and the rule is suppressible?"}
    SUPPRESSED["suppressed hit<br/>recorded, not counted"]
    MATCHED["matched review hit"]
    SEVERITY["5. Max severity<br/>deny > review > allow"]
    TIER["Review tier<br/>limit -> manager,<br/>foreign/velocity/duplicate/outlier -> finance,<br/>otherwise manager"]
    OUT["Decision<br/>action, primary, matched, suppressed,<br/>all 12 evaluations, approvals, reason"]

    CTX --> LIMITS
    CFG --> LIMITS
    L1 -->|"yes"| DN1
    L1 -->|"no"| L2
    L2 -->|"yes"| RV1
    L2 -->|"no"| OK1

    CTX --> BLOCKED
    CFG --> BLOCKED
    B1 -->|"yes"| DN2
    B1 -->|"no"| OK2

    CTX --> RULES
    CFG --> RULES
    RULES --> BYPASS
    BYPASS -->|"suppressible and approved vendor"| SUPPRESSED
    BYPASS -->|"otherwise"| MATCHED

    DN1 --> SEVERITY
    DN2 --> SEVERITY
    RV1 --> SEVERITY
    MATCHED --> SEVERITY
    SUPPRESSED --> SEVERITY
    OK1 --> SEVERITY
    OK2 --> SEVERITY
    SEVERITY --> TIER
    TIER --> OUT
```

What the diagram deliberately leaves out: outcome labels, `riskOutcome`/`riskType`/`outcomeSource`,
and the risk-engine score never enter `PolicyContext` or the evaluator, and the bypass suppresses only
the time, country, and new-merchant reviews (never the limits, the blocked category, velocity,
duplicates, or the outlier rule). The risk score is report-only in this build.

Sources: [`../openspec/specs/policy-evaluation/spec.md`](../openspec/specs/policy-evaluation/spec.md),
[`packages/domain/src/evaluator.ts`](../packages/domain/src/evaluator.ts),
[`../openspec/specs/outcome-feedback/spec.md`](../openspec/specs/outcome-feedback/spec.md).

## Current: simulation sequence

Synchronous, stateless, one request. The response is the result: metrics, one compact decision per
evaluated row, optional flips, and the pipeline state. Nothing is persisted and there is no run
record.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Browser (/simulator)
    participant W as web
    participant S as simopt
    participant DC as db-control
    participant CH as ClickHouse
    participant L as ledger

    UI->>W: POST /api/simulate with policyVersionId, baselineVersionId, from, to, asOf
    W->>S: rewrite to simopt /api/simulate
    S->>S: validate the payload (400 INVALID_PAYLOAD, INVALID_DATE, INVALID_RANGE)
    S->>DC: read the policy version and the optional baseline version
    DC-->>S: config, hash, stored metrics
    S->>CH: SELECT feature rows FINAL where occurredAt within range and asOf/featureVersion pin the state
    CH-->>S: rows in occurrence order with their stored label fields
    S->>S: evaluate every row with the pure evaluator
    S->>S: compute metrics (decision mix, bad approvals, false rejections, review cost, coverage)
    alt baseline supplied
        S->>S: count flips by destination and keep the first 50 in row order
    end
    S->>CH: read the ingest watermark
    S->>L: GET /health totals
    S->>S: lag = max(0, ledger transactions - feature rows)
    S-->>W: 200 with metrics, compact decisions, flips, dataset and pipeline state
    W-->>UI: response body
    Note over S,UI: no result is stored. A reload or a repeat request recomputes it. The 30k body is ~19 MB and paged on the client.
```

Sources: [`../openspec/specs/policy-simulation/spec.md`](../openspec/specs/policy-simulation/spec.md),
[`apps/simopt/src/sim/routes.ts`](../apps/simopt/src/sim/routes.ts),
[`apps/simopt/src/sim/simulate.ts`](../apps/simopt/src/sim/simulate.ts).

## Current: optimizer sequence

One target per run, the other outcomes as caps. The search is a deterministic coordinate hill climb
over the selected knobs, on a train split only; validation decides feasibility, never the search. The
optimizer is a pure proposal: accepting it creates exactly one draft and never activates.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Browser (/optimizer)
    participant S as simopt
    participant DC as db-control
    participant CH as ClickHouse
    participant POL as policy API

    UI->>S: POST /api/optimize
    Note over UI,S: baselineVersionId, knobIds, target, badApprovalMeasure,<br/>targetReviewReduction, minReviewReduction, minObjectiveReduction,<br/>maxReviewRateRelative, maxBadApprovalRelative,<br/>maxFalseRejectionDelta, maxDenyRateDelta, seed,<br/>maxEvaluations (300), maxWallClockMs (20 s)
    S->>S: validate bounds (400 INVALID_PAYLOAD, NO_KNOBS_SELECTED)
    S->>DC: read the baseline version config
    DC-->>S: PolicyConfig
    S->>CH: SELECT labeled feature rows FINAL at labelAsOf, matured labels only
    CH-->>S: rows with bad/clean/unknown labels
    S->>S: classify target and caps on train and validation splits

    loop coordinate hill climb until budget or convergence
        S->>S: try a neighbour of one selected knob
        S->>S: accept only a strict target improvement that passes every cap
        S->>S: halve the numeric step when no neighbour improves
    end

    S->>S: validate the top candidates on the validation split
    S->>S: compute diffs, flips sample, feasibility, history
    S->>CH: read the ingest watermark
    S->>S: lag = max(0, ledger transactions - feature rows)
    S-->>UI: 200 with candidate config, metrics per split, target, measure,<br/>caps, reductions, diffs, flips, feasibility, budget, pipeline state

    UI->>POL: POST /api/policies/:id/versions with the candidate config
    Note over POL: accept creates exactly one draft. It never activates.<br/>Activation is a separate explicit step.
    POL-->>UI: 201 draft version
```

The current contract, in one place:

| Piece | Current value |
| --- | --- |
| Targets | `review_rate` (manual approvals, default), `bad_approvals`, `deny_rate`, `review_cost` |
| Bad-approval measure | `rate` (default) or `amount`; the target and its cap use the same measure |
| Knobs | 17 in [`packages/optimizer/src/knobs.ts`](../packages/optimizer/src/knobs.ts); three selected by default (after hours, weekend, new merchant) |
| Search | coordinate hill climb, step halving, no random numbers, train-only guidance |
| Caps | manual approvals +5% relative, bad approvals +5% relative on the chosen measure, false rejections +1 pp, denials +1 pp |
| Minimum target reduction | 20% for review mode (`minReviewReduction`), 10% for the other targets (`minObjectiveReduction`), on train and validation |
| Displayed only | `targetReviewReduction` (30% default) — it never decides feasibility |
| Review cost | 1200 cents per review + 200 cents per denial ($12 + $2), in both the metrics and the cost target |
| Budget | `maxEvaluations` 300, `maxWallClockMs` 20 000; the evaluation budget is the deterministic limit |
| Output | candidate config, metrics per split and full, target, measure, caps, per-split reductions, diffs, flips, feasibility, history, dataset and pipeline state |
| Side effects | none. Accept posts the config to `POST /api/policies/:id/versions` and creates a draft |

Sources: [`../openspec/specs/policy-optimization/spec.md`](../openspec/specs/policy-optimization/spec.md),
[`packages/optimizer/src/search.ts`](../packages/optimizer/src/search.ts),
[`packages/optimizer/src/knobs.ts`](../packages/optimizer/src/knobs.ts),
[`apps/simopt/src/sim/routes.ts`](../apps/simopt/src/sim/routes.ts).

## Current: policy-version lifecycle

Immutable configuration, one active version per policy, archived is terminal. Activation is one
transaction that flips the draft to active, archives the previous active, and re-points the policy's
`activeVersionId`. A reset deletes every non-baseline version and restores `pv_baseline`.

```mermaid
stateDiagram-v2
    [*] --> draft: save a version (policy editor or optimizer accept)
    draft --> active: activate (archives the previous active in one transaction)
    active --> archived: another draft is activated
    archived --> [*]: terminal, cannot be activated again
    active --> [*]: reset deletes it and restores pv_baseline
    draft --> [*]: reset deletes it

    note right of active
        At most one active version per policy.
        Version name/description, configuration,
        hash and stored metrics never change on
        activation.
    end note

    note right of draft
        Created by saving the fixed-form editor
        or by accepting an optimizer candidate.
        Never activated automatically.
    end note
```

Editing a policy creates a new version; it never rewrites one. The policy **name** is the stable
policy identity, set at policy creation/seed, and no policy-level rename endpoint exists. Version
metadata (**version name** and optional **description**) is written with the version, is excluded from
the configuration hash, and changes only by creating another version. Activating a version changes the
active version's label/description but never the policy name.

Sources: [`../openspec/specs/policy-management/spec.md`](../openspec/specs/policy-management/spec.md),
[`packages/domain/src/policy-lifecycle.ts`](../packages/domain/src/policy-lifecycle.ts),
[`apps/simopt/src/policies/service.ts`](../apps/simopt/src/policies/service.ts),
[`apps/simopt/src/admin/control.ts`](../apps/simopt/src/admin/control.ts).

## Current: data model across db-ledger, db-control, and ClickHouse

Three stores, three owners, no foreign key across a store boundary. The ClickHouse rows are a
projection of the ledger's event stream keyed by `transaction_id`; the relationship is logical and the
only durable link is the event.

```mermaid
erDiagram
    DEPARTMENT ||--o{ EMPLOYEE : "has"
    EMPLOYEE ||--o{ TRANSACTION : "makes"
    MERCHANT ||--o{ TRANSACTION : "receives"
    POLICY ||--o{ POLICY_VERSION : "versions"
    POLICY |o--o| POLICY_VERSION : "activeVersionId"

    DEPARTMENT {
        string id PK
        string name
    }
    EMPLOYEE {
        string id PK
        string departmentId FK
        string seniority
        string country
    }
    MERCHANT {
        string id PK
        string category
        string country
        bool approvedVendor
    }
    TRANSACTION {
        string id PK
        string employeeId FK
        string merchantId FK
        int amountCents
        datetime occurredAt
        bool isStory
        string riskOutcome
        string outcomeSource
    }
    LEDGER_META {
        string id PK
        int seed
        string featureVersion
        string fingerprint
        int rowCount
    }
    POLICY {
        string id PK
        string name
        string activeVersionId FK
    }
    POLICY_VERSION {
        string id PK
        string policyId FK
        int version
        string name
        string description
        json config
        string configHash
        string status
        json metrics
    }
```

The ClickHouse side is a separate diagram because it shares no keys with the Postgres stores in the
database sense — only `transaction_id` carried by the event:

```mermaid
erDiagram
    TRANSACTION ||..o{ POLICY_FEATURE_ROWS : "derived by TransactionCreated, no FK"
    INGEST_STATE ||..o{ POLICY_FEATURE_ROWS : "watermark, no FK"

    TRANSACTION {
        string id "db-ledger, owned by ledger"
        string employeeId
        string merchantId
        int amountCents
        datetime occurredAt
    }
    POLICY_FEATURE_ROWS {
        string transaction_id "sort key with feature_version"
        string feature_version "sort key"
        datetime occurred_at
        int amount_cents
        string merchant_category
        int employee_daily_spend_cents
        int employee_txn_count_24h
        int duplicate_count_48h
        float amount_zscore
        bool is_new_merchant
        bool is_story
        string risk_outcome "label, low cardinality"
        string outcome_source "label, low cardinality"
        datetime label_matured_at
        int risk_score "report-only, nullable"
    }
    INGEST_STATE {
        string id "single current row"
        datetime last_processed_event_at
        int processed_event_count
        string last_event_id
        datetime updated_at
    }
```

| Store | Owner | Entities | Authoritative definition |
| --- | --- | --- | --- |
| `db-ledger` | ledger | `Department`, `Employee`, `Merchant`, `Transaction`, `LedgerMeta` | [`prisma/ledger/schema.prisma`](../prisma/ledger/schema.prisma) |
| `db-control` | simopt | `Policy`, `PolicyVersion` (one `activeVersionId` pointer) | [`prisma/control/schema.prisma`](../prisma/control/schema.prisma) |
| `clickhouse` | simopt | `policy_feature_rows` (`ReplacingMergeTree` ordered by `(feature_version, transaction_id)`), `ingest_state` (one `current` row) | [`apps/simopt/src/clickhouse/ddl.ts`](../apps/simopt/src/clickhouse/ddl.ts) |
| `db-queue` | pg-boss, transport only | the `pgboss` schema; `TransactionCreated` v1 jobs | [`apps/simopt/src/ingest/event.ts`](../apps/simopt/src/ingest/event.ts) |

Notes on the model:

- No store has a database-level reference to another store. The ledger's `Transaction.id` reaches
  ClickHouse through the event payload and becomes `policy_feature_rows.transaction_id`.
- `policy_feature_rows` is live: one logical row per `(feature_version, transaction_id)`, with
  `occurred_at <= asOf` plus `feature_version` as the cutoff. There is no snapshot, dataset version,
  READY/v2 promotion, or per-row version history.
- `ingest_state` is the consumer watermark: last processed event time, processed-event counter, and
  last event id, versioned by `updated_at` so `FINAL` reads the newest write.
- Labels (`risk_outcome`, `risk_type`, `outcome_source`, `label_matured_at`) and the report-only
  risk-engine fields are stored on the feature row for metrics. They never enter `PolicyContext` or
  the evaluator.
- There is no `db-analytics` store in this model. `prisma/analytics` exists only for the rollback path
  in [`rollback-clickhouse.md`](rollback-clickhouse.md).

## Current API inventory

The API is **internal**. The only clients are the Next.js UI (through the same-origin rewrites) and
[`scripts/e2e.ts`](../scripts/e2e.ts). There is no OpenAPI document — see the decision note below.

### Web: rewrites and proxy (no route handlers)

`apps/web` has no `app/api/**` route handlers of its own. [`apps/web/next.config.ts`](../apps/web/next.config.ts)
proxies same-origin paths in `beforeFiles` order, so `/api/*` and `/ledger/*` reach the services even
though the path also matches a page route.

| Method | Path (browser) | Destination | Purpose |
| --- | --- | --- | --- |
| any | `/api/health` | `GET simopt /health` | Product health path; exact entry so the wildcard does not request simopt's `/api/health` |
| any | `/api/*` | `simopt /api/*` | Product API: policies, simulate, evaluate, optimize, data summary, data reset |
| any | `/ledger/*` | `ledger /*` | Ledger surface: `/ledger/health` → ledger `GET /health`, `/ledger/master-data` → ledger `GET /master-data` (manual transaction builder), `/ledger/transactions` → ledger `POST /transactions`, `/ledger/admin/reset` → ledger `POST /admin/reset` |

The proxy timeout is raised to 240 s (`experimental.proxyTimeout`) because the synchronous reset drains
the republished event stream before answering (~2 min at 30k rows) and Next's 30 s default would cut
it off.

### simopt (owner of `db-control`, ClickHouse, and the ingestion consumer)

| Method | Path | Purpose | Owning capability | Route module |
| --- | --- | --- | --- | --- |
| GET | `/health` | Probe `db-control`, ClickHouse, and `db-queue`; report dataset metadata, ingest watermark, feature-row count, ledger totals, and lag. `503` when a required store is down | `platform-operations`, `clickhouse-analytics`, `ledger-ingestion` | [`health/routes.ts`](../apps/simopt/src/health/routes.ts) |
| GET | `/api/data/summary` | Data screen and dashboard read model: analytics totals, feature-row count, dataset metadata, label coverage, story rows, active policy, ingest watermark, ledger totals, lag | `spend-dataset`, `dashboard` | [`data/routes.ts`](../apps/simopt/src/data/routes.ts) |
| POST | `/api/data/reset` | Product reset path for the data screen; same handler and body as `/admin/reset` | `ledger-ingestion`, `platform-operations` | [`admin/routes.ts`](../apps/simopt/src/admin/routes.ts) |
| POST | `/admin/drain` | Process everything queued synchronously; return the processed count and lag. Test/readiness seam, not a job lifecycle | `ledger-ingestion`, `platform-operations` | [`admin/routes.ts`](../apps/simopt/src/admin/routes.ts) |
| POST | `/admin/reset` | Orchestrated two-service reset: purge the queue, truncate ClickHouse, restore `pv_baseline`, truncate and reseed the ledger over HTTP, republish, drain | `ledger-ingestion`, `platform-operations` | [`admin/routes.ts`](../apps/simopt/src/admin/routes.ts) |
| GET | `/api/policies` | List policies with versions (version name/description), active pointer, and stored metrics | `policy-management` | [`policies/routes.ts`](../apps/simopt/src/policies/routes.ts) |
| GET | `/api/policies/:id` | Policy detail with versions and the active version | `policy-management` | [`policies/routes.ts`](../apps/simopt/src/policies/routes.ts) |
| POST | `/api/policies/:id/versions` | Save a named draft from the editor or an optimizer accept (`{ config, name, description? }`); validates the fixed schema and version metadata, and records metrics computed from ClickHouse | `policy-management` | [`policies/routes.ts`](../apps/simopt/src/policies/routes.ts) |
| POST | `/api/policies/:id/activate` | Activate a draft, archive the previous active, re-point `activeVersionId` in one transaction | `policy-management` | [`policies/routes.ts`](../apps/simopt/src/policies/routes.ts) |
| GET | `/api/policies/:id/compare?from=&to=` | Structural config diff plus metric deltas between two versions | `policy-management` | [`policies/routes.ts`](../apps/simopt/src/policies/routes.ts) |
| POST | `/api/simulate` | Full synchronous replay: metrics, one compact decision per row, flips against a baseline, dataset and pipeline state (~19 MB at 30k rows) | `policy-simulation` | [`sim/routes.ts`](../apps/simopt/src/sim/routes.ts) |
| GET | `/api/evaluate?policyVersionId=&transactionId=` | One stored transaction's full twelve-check explanation | `policy-evaluation` | [`sim/routes.ts`](../apps/simopt/src/sim/routes.ts) |
| POST | `/api/evaluate` | Hypothetical transaction (single-transaction builder): body `{ policyVersionId, context }`, reads `db-control` only, evaluates, writes nothing and never reads ClickHouse | `policy-evaluation`, `policy-simulation` | [`sim/routes.ts`](../apps/simopt/src/sim/routes.ts) |
| POST | `/api/optimize` | Synchronous guarded coordinate hill climb; returns a proposal and never persists it | `policy-optimization` | [`sim/routes.ts`](../apps/simopt/src/sim/routes.ts) |

### ledger (owner of `db-ledger`, publisher into `db-queue`)

| Method | Path | Purpose | Owning capability | Route module |
| --- | --- | --- | --- | --- |
| POST | `/transactions` | Batch intake: validate, commit atomically, then publish one event per committed row. `201` even when the publish failed | `ledger-ingestion` | [`transactions/routes.ts`](../apps/ledger/src/transactions/routes.ts) |
| GET | `/master-data` | Read-only departments, employees (with department), and merchants for the data screen's manual transaction builder. `503` when `db-ledger` is unreadable; no write path | `ledger-ingestion`, `dashboard` | [`master-data/routes.ts`](../apps/ledger/src/master-data/routes.ts) |
| GET | `/health` | Probe `db-ledger` and `db-queue`; report seeded totals, seed identity, feature version, and fingerprint | `platform-operations` | [`health/routes.ts`](../apps/ledger/src/health/routes.ts) |
| POST | `/admin/reset` | Truncate the ledger, purge the queue, reseed through the ingest path, republish; returns the reset summary | `ledger-ingestion`, `platform-operations` | [`admin/routes.ts`](../apps/ledger/src/admin/routes.ts) |

### ClickHouse bootstrap (not HTTP)

| Command | Purpose | Source |
| --- | --- | --- |
| `npm run clickhouse:bootstrap` | Create the database, `policy_feature_rows`, and `ingest_state` idempotently, then verify engine, sort key, and column types. Run by `init` after the Prisma chains, safe to run repeatedly | [`apps/simopt/src/clickhouse/bootstrap.ts`](../apps/simopt/src/clickhouse/bootstrap.ts), [`ddl.ts`](../apps/simopt/src/clickhouse/ddl.ts) |

Every endpoint uses the same error envelope, `{ error: { code, message, details? } }`: `400` for
validation, `404` for a missing resource, `422` for an unseeded or insufficient dataset, `503` for an
unconfigured or unreachable store, `500` for an unexpected failure. Clients branch on the code, not the
prose.

### Why there is no OpenAPI document

The API is internal: the web UI is the only product client and `scripts/e2e.ts` is the only other
caller. The payloads are domain-shaped (a fixed policy config, feature rows, optimizer results), the
repository has no generator, linter, or contract test for a machine-readable document, and the service
boundary that would own one has just finished moving from a monolith to three deployables. A
hand-written `openapi.yaml` would be a second contract that silently drifts from the handlers.

This inventory is the reference for now, and a route change updates it in the same commit. **Revisit
when** an external consumer, a generated client, or a contract test appears. At that point generate the
document from the request schemas at the boundary that owns them (simopt for the product API, ledger
for intake) instead of maintaining a static file by hand. The decision is recorded in
[`decisions.md`](decisions.md) (rows 35 and 36).

## Historical: pre-split monolith

Kept only to answer "what did this replace?". The layout below is **not running**; it was replaced by
`split-ledger-and-simopt`, whose Postgres analytics store was then replaced by ClickHouse in
`adopt-clickhouse-analytics`. Both changes are archived.

```mermaid
flowchart LR
    subgraph old["HISTORICAL - pre-split monolith, no longer running"]
        B2(["Browser"])
        APP["one Next.js 16 app<br/>UI pages and 11 app/api/** route handlers<br/>Prisma, domain and optimizer in-process"]
        DB2[("one Postgres 16<br/>transactions, policies, feature rows,<br/>outcome events, feature metadata")]
        INIT2["one-shot init<br/>migrate and seed"]
    end
    B2 --> APP
    APP --> DB2
    INIT2 --> DB2
```

The monolith bought simplicity: one database, one owner, everything writable in one place, no queue,
no lag to explain. It cost the properties the current system is built on — independent store ownership,
a derived analytics store that can be rebuilt from the event stream, a UI that cannot reach a database,
and a service boundary a non-TypeScript port could later replace one side of.

Intermediate state, also historical: the split shipped four Postgres stores, with `db-analytics` on
host port 5436 holding `PolicyFeatureRow`. `adopt-clickhouse-analytics` replaced that store with
ClickHouse and removed the service and port; `prisma/analytics` remains only for the verified rollback.

Links: [`openspec/changes/archive/2026-12-12-split-ledger-and-simopt/`](../openspec/changes/archive/2026-12-12-split-ledger-and-simopt),
[`openspec/changes/archive/2026-12-12-adopt-clickhouse-analytics/`](../openspec/changes/archive/2026-12-12-adopt-clickhouse-analytics),
[`rollback-clickhouse.md`](rollback-clickhouse.md).

## Future options

Nothing here is built, and nothing here is drawn as a topology. Deferred options and their revisit
triggers live in [`backlog.md`](backlog.md) — for orientation: an async run model (rejected for v1),
server-side decision paging, Redis or a feature store, Kafka/RabbitMQ in place of pg-boss, an
aggregate cube, optimizer replicas, ClickHouse-side search optimizations (masks, prefix sums,
sampling, successive halving), approval/RBAC around activation, a real outcome feed, and 3M-scale work.
Each entry names the evidence that would promote it into a change. The service boundary, the fixed
policy form, and the synchronous contracts are the current answers to those questions.

## Maintenance

- The page is explanatory. `openspec/specs/` wins over it, and the schemas win over the data-model
  diagrams.
- Every diagram links the file or spec it came from. Change the source, change the diagram, in the same
  commit; if the diagram truly did not change, say so in the change's notes.
- Add or remove a route, and the API inventory changes with it.
- Mermaid blocks are reviewed as text and rendered by GitHub or an editor preview; there is no SVG
  export, CLI, or build step, and none should be added for this page.
