# SpendLab

SpendLab is a corporate spend-policy lab. It lets you simulate a policy configuration against transaction history, search for better configurations under explicit guardrails, and make spend-policy decisions from evidence instead of intuition. It runs as three deployables — a Next.js UI, a ledger service, and a simulator/optimizer service — over three Postgres stores and ClickHouse.

## The problem

Corporate spend policy is usually a static set of limits and rules, changed on intuition. Tighten it and reviewers drown while employees get blocked; loosen it and bad spend slips through. In practice, the feedback loop is a production incident: you learn whether a policy was too tight or too loose only after it has already affected employees and reviewers. SpendLab collapses that loop into one synchronous experiment: replay a year of spend against a candidate policy, show the decision mix, the review cost, and the observed bad-approval rate, then search the policy space under explicit guardrails.

In my research, I did not find a spend-control product that offers this kind of simulation, let alone optimization. My impression is that most corporate spend policies are still based on intuition rather than tested against historical data, which makes this a promising product direction. I did not run an exhaustive market study, so I treat this as a working hypothesis rather than a proven market gap.

## The approach

A policy simulator is only useful if it is reproducible and honest. The same seed, policy, feature version, and analytics state must produce identical decisions. Trade-offs must be visible, and every decision must be explainable. Once those requirements were fixed, I built the rest of the system around them.

My focus was on the simulator and the optimizer, since they are the core of the product. The spend-control system around them is intentionally a thin placeholder: I deliberately did not invest time in user management, authentication, permissions, or approval flows, because that system is not the product I am demonstrating. I needed a ledger as the source of truth, a queue to replicate transactions into the analytics store, and a UI with a stable contract to consume the simulator and optimizer.

For the optimizer, I focused on the contract: one target, caps, a train/validation split, deterministic search, and a pure proposal. Conducting an in-depth optimization study in three days was not feasible, and it would have been pointless with synthetic data, so I prioritized defining a contract that future algorithms could satisfy. The current search is a coordinate hill climb. It is simple and can stop at a local optimum, but it produces coherent results, and the search sits behind a stable contract: the algorithm can be replaced later without changing the services or the response shape.

The system has four components:

- **Ledger** — the source of truth. It stores normalized transactions and master data, and publishes events per new transaction or new transaction outcomes to the queue for simopt to consume.
- **Simopt** (a portmanteau of *simulator* and *optimizer*) — owns policy versions, replays them over transaction history, computes the decision mix (allow/review/deny), bad-approval and false-rejection rates, review cost, and label coverage, and runs the optimizer.
- **Queue** — asynchronously carries new transactions and outcome-feedback events, so simopt can upsert them into its analytics store.
- **UI** — Next.js and React; it talks to the services through same-origin HTTP routes.

The services are isolated by ownership: no service reads another service's store, and the UI has no database access. The remaining coupling is HTTP and the versioned event envelope.

The seeded dataset has 30,010 transactions. The baseline policy reviews 57.9% of them; the default optimizer run brings that to 20.4%, while bad approvals fall from 11.8% to 5.8% and the deny rate stays at 6.1%.

## Key decisions

I placed the simulator and optimizer in a separate service with its own stores because:

- I did not want policy simulations to interfere with the transactional path.
- I expected simulation and optimization to have a bursty load pattern rather than the gradual load of a transaction service, so they need their own scaling configuration.
- Simulation and optimization are data-intensive and need a denormalized feature-row model optimized for columnar access and large scans, so a separate derived dataset was justified regardless.

On the other hand, because the simulator and the optimizer share the same data model and load pattern, I kept both in the same service (simopt).

Replication from the ledger to simopt is asynchronous and fire-and-forget. The analytics view can tolerate gaps in a way the ledger cannot, so an outbox, automatic retries, or a dead-letter queue would add complexity without protecting anything critical in that path. Simulation and optimization also stay synchronous: the response is the result, and at this dataset size a run lifecycle would add more machinery than value.

All three deployables are written in TypeScript. Only the UI uses Next.js; the services use Fastify. A single language keeps the codebase approachable for both me and the coding agent.

## Trade-offs

- **Synchronous, stateless simulation and optimization.**
  - Why: if the dataset outgrows a single request, the first question is whether the full history is really needed; capping the evaluated window may be enough. Only if it is not would I move to an asynchronous run lifecycle. Async is therefore a situational evolution, not a default.
  - What it costs: a 19 MB response, client-side paging, and no run history or progress; this is not a 3M-row architecture.
- **Three deployables, one owner per store, and no database access from the UI.**
  - Why: each service has a clear owner and reason to change; the UI cannot reach a store; a service written in another language could replace one side behind the same contract later.
  - What it costs: more moving parts, initialization ordering, HTTP hops, and two service logs instead of one stack trace.
- **Fire-and-forget ingestion with accepted loss.**
  - Why: intake must never wait on the analytics path, and small, visible gaps are acceptable for simulation and optimization.
  - What it costs: a lost event leaves a permanent gap until a reset or a re-drain; lag is the only signal.
- **ClickHouse for derived rows.**
  - Why: the rows are scan-heavy and rebuildable from the event stream; a separate analytics store also keeps large scans away from the transactional databases.
  - What it costs: a second storage engine and operational surface, and every analytics read pays for `FINAL` deduplication.
- **Fixed-form policy with max-severity aggregation.**
  - Why: order-independent, typed, diffable, explainable, and compatible with a bounded knob search.
  - What it costs: less expressive than a condition builder; unusual policies require a schema change.
- **Observed outcomes with a 90-day maturity window.**
  - Why: real systems see delayed, incomplete outcomes, not a counterfactual oracle; a stored label such as `expectedAction` would hide provenance and maturity.
  - What it costs: labels are unknown until maturity, and selection bias from reviewed rows is a stated assumption rather than a corrected one.
- **Risk score is report-only.**
  - Why: the score is an imperfect decision-time input, not the judge; a rule would change the fixed policy schema, the editor, the knob contract, and the documented demo numbers. Tight SLAs may also require policy evaluation and risk assessment to run in parallel rather than sequentially, so keeping the score report-only avoids coupling the evaluator to the risk engine's latency.
  - What it costs: the score does not influence decisions or optimization in this build.
- **One optimizer target plus caps, with a deterministic search and a train/validation split.**
  - Why: one target keeps acceptance, sorting, feasibility, and the score explainable; caps encode the harms the target must not trade away; determinism makes the run reproducible.
  - What it costs: the initial hill-climbing search can stop at a local optimum, and there is no Pareto front or weighted multi-objective search; the wall-clock and evaluation budgets can also truncate a run.

## How I used AI tools

I used Command Code as the primary implementation agent, with a workflow designed around one fact: an agent has no memory of yesterday's decisions unless the repository carries them. I set the product direction and the architecture, wrote and approved the contracts, reviewed each change, and ran the acceptance. The agent did most of the code, tests, and documentation inside those boundaries. The history shows the shape of it: 63 commits over three days, mostly implement/archive pairs.

Every behavior change starts as an OpenSpec change with a proposal, design, spec delta, and task list. The agent works the tasks in order, verifies, and archives. The archived changes keep the rationale, so a later session can pick up a capability without re-deriving why it exists.

The agents can use `npm run verify` (lint, unit tests, production build) plus the golden-path end-to-end run for validations; the seed fingerprint and the documented rates acted as regression tests against behavior drift. The specs and `AGENTS.md` also carry the hard non-goals — no outbox, no run model, no snapshots, no generic rule builder — which helped keep the agent from reintroducing deleted machinery.

One change at a time: topology first, then the storage engine, then smaller product changes. Each landed with its own verification before the next began.

## What I'd do next

- **Deepen the product.**
  - Scenario comparison.
  - Scheduled re-optimization with drift detection.
  - Policy scoping by department, merchant, or employee group (a high-priority gap; today the policy is org-wide).
- **Adapt to real data.**
  - Feature availability will differ by organization, so the policy schema and feature pipeline need to handle missing or differently sourced inputs.
- **Production readiness** (once real usage data is available).
  - **Identity and tenancy** Tenant isolation and authentication/authorization if the API ever becomes public.
  - **Release engineering.** CI gates, reproducible signed images, staging environment, secrets management, versioned migrations, and a tested rollback for both application and schema changes.
  - **Observability and SLOs.** Define targets for ingest freshness and lag, simulation p95 latency, optimizer completion, and label coverage; trace requests across web, ledger, and simopt; alert on lag, lost events, failed drains, and stale analytics; keep runbooks for the on-call path.
  - **Reliability and scale.** Load-test realistic concurrency, scale the consumer with backpressure, size ClickHouse from measured scans, move decision paging or results server-side, isolate optimizer work if it competes with simulations, and verify graceful degradation when analytics is stale.
  - **Data lifecycle and disaster recovery.** Define RPO/RTO, rehearse backup and restore for Postgres and ClickHouse, and prove that the analytics store can be rebuilt from the event stream.
  - **Security and compliance.** Threat model, PII and retention policy, encryption in transit and at rest, least-privilege database roles, dependency and image scanning, audit-log retention, and a compliance review before handling real employee data.
  - **Rollout.** Start in shadow mode (compute decisions without enforcing them) with one design-partner tenant, canary policy activations, a kill switch, and a rollback path that restores the previous active policy in one transaction.

---

## Technical reference

The rest of this README is the technical reference: topology, ingestion, data and API contracts, the optimizer, how to run it, and the demo flow.

### Status

The implementation is complete and every planned change is archived under `openspec/changes/archive/`: the split into three deployables, the ClickHouse analytics store, and transaction outcomes. The runtime is `web` + `ledger` + `simopt` over `db-ledger`, `db-queue` (transport only), `db-control`, and ClickHouse. `apps/web` is UI-only: no Prisma dependency, no `app/api/**` route handlers, and no seed or backend logic — every read goes to the services over HTTP and every client `/api/*` call is proxied by the rewrites. `scripts/e2e.ts` runs the golden path against the running stack — health through the proxy (both event lanes), the orchestrated reset with its synchronous drain, the baseline replay and the seeded label distribution, the default optimizer, accept/compare/draft replay, the activation contract, Save and Activate, a manual transaction with its outcome feedback, and a final reset that restores the seeded baseline policy. `npm run verify` (lint, unit tests, production build) and `npm run e2e` are the acceptance gates.

### Topology

| Deployable | Role | Stores / ports |
| --- | --- | --- |
| `apps/web` | Next.js UI only. No Prisma and no domain imports. `next.config.ts` rewrites `/api/*` to simopt and `/ledger/*` to the ledger; server components fetch the services instead of a database. | web on host `3000` |
| `apps/ledger` | Fastify service: `POST /transactions`, append-only outcome feedback (`POST /transactions/:id/outcomes`), the read-only `GET /master-data` listing the manual transaction builder selects from, deterministic seed loader for transactions and outcomes, `TransactionCreated` and `OutcomeObserved` v1 publisher, health, and reset. | own `db-ledger` on host `5433`; internal service port |
| `apps/simopt` | Fastify service: ingestion consumer for both event streams, two watermarks and lags, policy and policy-version API, synchronous simulation, evaluation, and optimization over derived labels, drain, and reset. | own `db-control` on host `5435` and the `clickhouse` analytics store on host `8123`; connects to `db-queue` on host `5434`; internal service port |
| `init` | One-shot: applies the ledger and control Prisma migration chains, bootstraps the ClickHouse tables, and seeds through the ledger ingest and feedback paths. `web` never migrates or seeds. | — |

`db-queue` is a dedicated Postgres instance holding only the `pgboss` schema; it is transport for `TransactionCreated` and `OutcomeObserved` events and has no product tables. `clickhouse` holds the derived analytics rows: `policy_feature_rows` (feature-only), the `transaction_outcomes` replica, and the `ingest_state` / `outcome_ingest_state` watermarks. It replaces the Postgres `db-analytics` store the split used to ship.

Packages and schemas:

- `packages/domain` and `packages/optimizer` receive the pure code unchanged; npm workspaces connect the packages to the apps.
- `prisma/ledger` and `prisma/control` hold the runtime schemas and migration chains. `db-queue` is managed by pg-boss, not Prisma; ClickHouse's schema is created by `npm run clickhouse:bootstrap`, not Prisma.

### Ingestion

Two event lanes, one pattern. The ledger commits, then publishes; simopt consumes, then reports a watermark and a lag per lane.

- **Transactions.** The ledger commits a transaction batch, then publishes one `TransactionCreated` v1 event per transaction to `db-queue`. A publish failure does not roll back the commit or fail the request.
- **Outcomes.** `POST /transactions/:id/outcomes` commits one append-only `transaction_outcomes` row and publishes one `OutcomeObserved` v1 event carrying the outcome identity, source, outcome, risk type, observed time, and optional amount. `TransactionCreated` v1 carries no outcome labels.
- There is no outbox, relay, automatic retry, dead-letter queue, or backoff in either lane. Loss is accepted and leaves a permanent gap until a reset.
- The simopt consumer processes ordered micro-batches: one `policy_feature_rows` row per `transactionId` and one `transaction_outcomes` replica row per outcome id. `ReplacingMergeTree` plus `FINAL` reads make duplicate deliveries collapse to one logical row. Unknown schema versions and invalid payloads are dropped without failing the process.
- Simopt reports the last processed event time, processed count, row count (`FINAL`), and lag for both lanes — `ingest`/`featureRows`/`lag` for transactions and `outcomeIngest`/`outcomeRows`/`outcomeLag` for outcomes — in health, the data summary, and the simulation/optimization dataset block. Either lane can be behind without the other; lag is zero once that lane is caught up (`lag` = ledger transactions − feature rows, `outcomeLag` = source outcomes − replica rows).
- `POST /admin/drain` processes everything currently queued in both lanes and returns the processed counts and both lags: a deterministic readiness seam, not a job lifecycle. There is no run id, progress endpoint, status URL, or cancel.
- Reset is orchestrated across the two services: purge both queues, truncate the ClickHouse feature rows, the outcome replica, and both watermarks, delete every non-baseline policy version and restore `pv_baseline`, truncate and reseed the ledger (transactions and outcomes), republish both event streams, and drain them synchronously.

### Outcome feedback

Outcomes are observations, not label columns. The data screen's **Outcome feedback** panel and the simulator decision drawer's **Record outcome** action both post one observation to `POST /ledger/transactions/:id/outcomes` (the ledger's `POST /transactions/:id/outcomes` through the rewrite):

- **Source of truth.** `db-ledger.transaction_outcomes` is append-only: one row per observation with `id`, `transactionId`, `source` (`chargeback`, `audit_finding`, `manager_override`), `outcome` (`bad`, `clean`), `riskType`, `observedAt`, optional `amountCents`, and `createdAt`. A transaction may collect several observations; none is edited or deleted, and none rewrites a feature row.
- **Replica.** The `OutcomeObserved` v1 event appends the observation to `clickhouse.transaction_outcomes`. The replica can lag or lose an event; the source stays durable and the read result reports the replica's watermark and lag.
- **Request contract.** `201` returns the committed observation, `400 INVALID_OUTCOME` rejects an invalid payload (including the derived states `assumed_clean`/`pending`, which are not observations), and `404 TRANSACTION_NOT_FOUND` rejects an unknown transaction. Nothing is stored on a rejection, and a publish failure after the commit is accepted.
- **Derived label.** The read path joins the replica to the feature row by `transactionId` and derives `bad`/`clean`/`unknown` at the label date, with the 90-day maturity window, `riskType`, `outcomeSource`, and `labelMaturedAt`. The evaluator never reads it.
- **Demo surfaces.** The panel shows the source/replica counts, the outcome lag, and the derived coverage; the drawer action keeps the current simulation result and asks the operator to re-run once the replica catches up. Neither surface evaluates a policy, updates a feature row, or invents a label before the replica holds the observation.

### Manual transaction builder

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
- **No observation, no label.** The payload carries no label field, and the feature row it becomes has no label column. Until an outcome is recorded its derived label is `unknown`/pending: the row is never counted as clean or bad and it lowers the label coverage by one.
- **Accepted is not consumed.** The form shows the ledger's 201
  (`{ accepted, rejected }`) immediately, then the pipeline numbers — ledger count,
  feature rows, and lag — read from `GET /api/data/summary`. While lag is non-zero
  the event is still queued and the feature row does not exist yet; once the
  consumer applies it, the row appears and lag returns to zero. There is no polling
  contract: the form refreshes once after the submit and on demand.
- **Feedback turns it into a labeled row.** Record an outcome for the new id from
  the same data screen (or from the simulator drawer); the source commits, the
  `OutcomeObserved` event reaches the replica, and the derived label becomes
  `bad`/`clean` with its source, risk type, and maturity. Until the replica
  catches up the row keeps its previous label and the panel shows the outcome lag.
- **Reset removes it.** `POST /api/data/reset` truncates the ledger, the ClickHouse
  feature rows, and the outcome replica, so the manual transaction, its feature
  row, and its observations go with the rest of the sandbox state. There is no
  separate delete endpoint.

### Run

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
npm run db:generate        # the ledger and control Prisma clients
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
runtime chains (ledger and control); there is no analytics migration. The web app owns no schema:
`apps/web` has no Prisma dependency and its client `/api/*` calls are proxied by `next.config.ts` to
simopt.

Reset the sandbox from `/data` or `POST /api/data/reset`. Reset purges both queues, truncates the
ClickHouse feature rows, the outcome replica, and both watermarks, deletes every policy version except
`pv_baseline` (restoring it as the active version), truncates and reseeds the ledger through the ingest
and feedback paths, republishes one event per transaction and per outcome, and drains both lanes
synchronously — roughly 30 s per reset (three green e2e runs measured 30.1–33.1 s per reset and
87.5–92.9 s for the whole golden path), with no progress endpoint and no cancel. Drafts and activations
are lost; the seeded dataset (30,010 transactions, 20,472 source outcomes) and the seeded baseline
policy come back.

Compose starts eight services. One deviation from the pre-split wording: `ledger` and `simopt`
must be running before `init` finishes, because `init` calls simopt's `POST /admin/drain`; both boot
against the stores (answering 503 until the migrations land) and are healthy before `web` is allowed
to start.

### ClickHouse analytics store

The analytics store is ClickHouse: the consumer writes it and every read (simulation, optimization,
evaluation, the data summary, health) goes through it. `db-analytics` Postgres is gone from the
runtime.

| Piece | What exists |
| --- | --- |
| Service | Compose `clickhouse`, image `clickhouse/clickhouse-server:26.8.62.8-alpine`, HTTP interface on host `8123`, named volume `clickhouse-data`, healthcheck `clickhouse-client … --query "SELECT 1"` |
| Credentials | development defaults `spendlab` / `spendlab`, database `spendlab` (same convention as the Postgres stores; see `.env.example`) |
| Tables | `spendlab.policy_feature_rows`: `ReplacingMergeTree` ordered by `(feature_version, transaction_id)`, `DateTime64(3, 'UTC')` timestamps, integer cents (`Int64`), `Bool`/`UInt32` flags and counts, `Float64` z-score, the report-only risk-engine columns, and `created_at DateTime64(3, 'UTC') DEFAULT now64(3)` — **no label columns**. `spendlab.transaction_outcomes`: the append-only outcome **replica**, deduplicated by outcome id and transaction. `spendlab.ingest_state` and `spendlab.outcome_ingest_state`: `ReplacingMergeTree(updated_at)` ordered by `id`, one `current` row each holding that lane's watermark and processed-event counter |
| Client | `apps/simopt/src/clickhouse/` — `@clickhouse/client` connection (lazy, so a dead store never blocks boot), a `SELECT 1` health probe reported as `analytics`/`clickhouse` in `GET /health`, typed snake_case mappers for both tables, and the batched insert/`FINAL` read seam |
| Bootstrap | `npm run clickhouse:bootstrap`: `CREATE DATABASE IF NOT EXISTS` + `CREATE TABLE IF NOT EXISTS` for the feature, outcome-replica, and watermark tables, then verifies engine, sort key, and column types. Idempotent — a second run creates nothing and exits 0. `init` runs it after the Prisma migrations |
| Removed | The `db-analytics` Postgres service, its host port `5436`, its schema (`prisma/analytics`), and the `analytics-data` volume. There is no Postgres analytics store and no rollback path |

The tables are derived and rebuildable: they hold no snapshot, dataset version, or backup artifact.
The outcome replica is rebuilt from the ledger's source rows by republishing the `OutcomeObserved`
stream (a reset does exactly that). If the layout drifts, the bootstrap fails with the exact mismatch
instead of adopting it; drop the tables, re-run the bootstrap, and drain the ledger to rebuild.

```bash
export CLICKHOUSE_URL=http://127.0.0.1:8123 CLICKHOUSE_DATABASE=spendlab \
       CLICKHOUSE_USER=spendlab CLICKHOUSE_PASSWORD=spendlab
npm run clickhouse:bootstrap   # safe to run any number of times
```

### Demo flow

1. Dashboard: baseline review rate, bad approvals, review cost, dataset and pipeline state.
2. Simulator: run the active policy over the analytics feature rows; open any decision to see its checks.
3. Single-transaction builder (`/simulator/one`): fill every policy input, derive the time fields from the occurrence timestamp, and evaluate one hypothetical transaction. The action, reason, matched and suppressed hits, and every check appear in place; nothing is stored and a reload discards the result.
4. Data screen — **outcome feedback**: the *Outcome feedback* panel already shows the seeded source/replica counts (20,472 each), the outcome lag, and the label coverage (100%). Paste a transaction id (a seeded one, or one the manual builder created), choose the source, outcome, and risk type, set an observed time inside the 2025 window, and submit. The emerald banner is the ledger's `201` — the **source** accepted the observation; the banner below it stays *source accepted, replica pending* until the `OutcomeObserved` event is applied, then turns into *replica applied* with the new lag and coverage. The label is derived from the replica, so until then the row keeps its previous label.
5. Data screen — **manual transaction**: send one **real** transaction from the manual transaction builder — pick a seeded employee and merchant, set the amount and occurrence time, submit, and watch the ledger count, feature rows, and lag. Accepted is queued: the feature row appears once the consumer applies the event. It has no observation yet, so its derived label is `unknown`/`pending` and it is never counted as clean or bad; recording an outcome for it (step 4) turns it into a labeled row.
6. Simulator — open any decision and use **Record outcome** in the drawer: the selected transaction is prefilled, the same form posts through the same endpoint, and the current simulation result is preserved. Close and re-run after the replica catches up to see the row's derived outcome and the metrics change; the drawer never evaluates a policy or rewrites a feature row.
7. Optimizer: select knobs, pick the target and the bad-approval measure, set the caps, run the search, inspect the target cut, the diff, and the flips.
8. Accept the candidate as a draft from the optimizer.
9. Re-run the simulator with the draft against v1.
10. Activate the draft — or save and activate from the version editor in one confirmed step; the dashboard and simulator default to the new active version.
11. Reset: counts, analytics rows (feature rows and the outcome replica), the fingerprint, both watermarks and lags, the manual transaction with its observations, and the active `pv_baseline` policy return to the seeded baseline.

Current seed: 30,010 transactions, 107 employees, 207 merchants.

### Labels and the risk score

Transactions are not judged against a stored oracle, and no label is stored on a feature row. Each
label is **derived at read time** from the transaction's append-only observations and the label date:

| `riskOutcome` | Meaning | `outcomeSource` |
| --- | --- | --- |
| `bad` | a bad outcome was observed at or before the label date | `chargeback`, `audit_finding`, `manager_override` |
| `clean` | the window elapsed with no bad outcome | `manager_override`, `assumed_clean` |
| `unknown` | the window is still open | `pending` |

The deterministic seed writes 20,472 observations to `db-ledger.transaction_outcomes` (3,440
chargebacks, 1,960 audit findings, 15,072 manager overrides) through the same feedback path the UI
uses, and publishes one `OutcomeObserved` per observation; the ClickHouse replica holds them and the
derivation joins it to each row's `occurredAt`. The rule is `deriveLabels` in `packages/domain`:
observations at or before the label date only, most severe decision wins, then the latest of the
deciding severity. `labelMaturedAt = occurredAt + 90 days`.

The default label date is `2026-02-28` (dataset end + 90 days), where every seeded row is matured and
the derived distribution is the documented 5,400 bad / 24,610 clean (100% coverage). An earlier date
leaves rows `unknown`: they are reported as coverage (labeled rows / total rows) and excluded from
label-dependent rates, never counted as clean. Bad approvals divide by matured allows and false
rejections by matured rows. A row with no observation is `unknown`/`pending`, never fabricated — that
is the state a manual transaction starts in.

`riskScore` (0–100, `risk-engine-sim@1`) is a decision-time estimate, not a label. It stays on the
feature row as a report-only input: it never enters `PolicyContext`, no policy rule or optimizer knob
references it, and per-band calibration on the dashboard and data screen is diagnostic. See
`docs/labels.md`.

Labels never enter `PolicyContext` or the evaluator: recording an outcome does not change a decision,
only the metrics, the coverage, and the optimizer's inputs.

### Stack

Next.js 16.5 · React 19 · TypeScript · Fastify · Prisma 6 · Postgres 16 (three stores) · ClickHouse (analytics store) · pg-boss · Tailwind 4 · Vitest · npm workspaces · Docker Compose.

### Data

Store ownership:

| Store | Tables | Purpose |
| --- | --- | --- |
| `db-ledger` | `Transaction`, `TransactionOutcome` (`transaction_outcomes`), `Department`, `Employee`, `Merchant`, seed metadata | Transactions and master data; the **authoritative, append-only** outcome observations; the seed fingerprint is ledger-side |
| `db-queue` | `pgboss` schema | `TransactionCreated` and `OutcomeObserved` v1 events only |
| `db-control` | `Policy`, `PolicyVersion` | Stable policy identity, immutable versions with version name/description and config, one active version, and optional metrics |
| `clickhouse` | `policy_feature_rows`, `transaction_outcomes`, `ingest_state`, `outcome_ingest_state` | The analytics store: one live feature row per delivered transaction (policy inputs, aggregates, report-only risk-engine score, **no label columns**), the derived outcome replica, and one watermark per lane. The Postgres `db-analytics` store of the split is retired. |

No dataset snapshots, no `datasetVersion`, no files. Simulators pin `occurredAt <= asOf` and
`featureVersion`; labels pin `labelAsOf` and are derived from the outcome replica. The analytics tables
are live and derived: they lag the ledger and their row counts can be lower when events are lost. There
is no decision-history or approval table: decisions are simulation response bodies, approvals are out of
scope, and the split deleted the pre-split `TransactionDecision` and `ApprovalRequest` models with the
root schema.

A manual transaction from the data screen (§ [Manual transaction builder](#manual-transaction-builder))
joins the same live tables: one `Transaction` row in `db-ledger`, one event, and one feature row in
ClickHouse once the consumer applies it. It has no observation yet, so its derived label is
`unknown`/`pending` and it is excluded from label-dependent rates instead of being counted as clean.
Recording an outcome for it appends to `transaction_outcomes` in both stores; a reset removes the
transaction, the feature row, and the observations.

### API

The paths and payloads of the pre-split API are unchanged except for version metadata and the outcome feedback endpoint: `POST /api/policies/:id/versions` now takes the required version `name` and optional `description`, the policy-level rename (`PATCH /api/policies/:id`) was removed, `POST /api/policies/:id/versions/activate` is the editor's Save and Activate action — the same payload with a different control transaction; the draft path and existing-draft activation are unchanged — and `POST /transactions/:id/outcomes` is the ledger's append-only feedback write behind the web's `/ledger/transactions/:id/outcomes`. Simopt serves the product API behind the Next rewrites.

| Endpoint | Owner | Purpose |
| --- | --- | --- |
| `POST /transactions` | ledger | Batch intake; persists, commits, then publishes events |
| `POST /transactions/:id/outcomes` | ledger | Append one outcome observation `{ source, outcome, riskType, observedAt, amountCents? }` for an existing transaction, then publish `OutcomeObserved` v1. `201` committed, `400 INVALID_OUTCOME`, `404 TRANSACTION_NOT_FOUND` |
| `GET /master-data` | ledger | Read-only departments, employees, and merchants for the manual transaction builder (`/ledger/master-data` through the web) |
| `GET /health` | ledger, simopt | Per-service store status; the ledger adds its source outcome count, simopt adds dataset metadata plus both watermarks, row counts, and lags |
| `POST /admin/reset` | ledger, simopt | Per-service reset steps; internal, orchestrated by the data-screen reset |
| `POST /admin/drain` | simopt | Process both event queues; deterministic test seam, not a job lifecycle |
| `GET /api/health` | simopt | DB and dataset status, proxied by web |
| `GET /api/data/summary` | simopt | Counts, derived label coverage, story sample, both lanes' watermarks and lags, pipeline state |
| `POST /api/data/reset` | simopt | Orchestrated sandbox reset across services |
| `GET /api/policies`, `/api/policies/:id` | simopt | Policy versions |
| `POST /api/policies/:id/versions` | simopt | Save a named draft version `{ config, name, description? }` (policy editor or optimizer accept) |
| `POST /api/policies/:id/versions/activate` | simopt | Save and Activate: the same payload, creating one version already active, archiving the previous active, and moving the pointer in one transaction |
| `POST /api/policies/:id/activate` | simopt | Activate an existing draft; archives the previous active |
| `GET /api/policies/:id/compare?from=&to=` | simopt | Structural diff |
| `POST /api/simulate` | simopt | Full replay; metrics + compact decisions + flips |
| `GET /api/evaluate` | simopt | One stored transaction's full check list and its derived label |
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
labels and risk-engine fields are not part of the request schema: a payload that carries
them is rejected, and the evaluator never reads them. The builder at
`/simulator/one` derives `hourOfDay`, `dayOfWeek`, and `isWeekend` from the chosen
timestamp in UTC and keeps the result in component state only, so a reload loses
it.

Label fields in responses:

- Compact decisions and the evaluation detail carry the **derived** `riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`, plus the risk-engine score (`riskScore`, `riskEngineVersion`, `riskScoreAsOf`). `expectedAction` is no longer returned.
- Simulation and optimizer responses report `labelAsOf`, labeled rows, unknown rows, coverage, both watermarks (`ingest`, `outcomeIngest`), and both lags (`lag`, `outcomeLag`); the data summary and health endpoint report the same metadata, and a `400`/`404` from the feedback endpoint stores nothing.

### Optimizer contract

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

### Commands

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
npm run db:generate     # ledger and control Prisma clients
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
```

`npm run db:migrate` applies the ledger and control chains. Every command documented here exists in
the root, `apps/*`, or `packages/*` `package.json`. There is no root `prisma/schema.prisma`, no root
migrations, no `prisma.seed` config, and no `db:push`: each schema lives under `prisma/ledger` and
`prisma/control`, the ClickHouse schema lives in `apps/simopt/src/clickhouse/ddl.ts` and is
applied by `npm run clickhouse:bootstrap`, and the web app has neither a Prisma dependency nor a
route handler of its own.

### Docs

- `openspec/specs/` — current behavior contract; start here.
- `openspec/changes/` — planned changes and archived baselines; `adopt-clickhouse-analytics` and `transaction-outcomes` are archived under `openspec/changes/archive/`.
- [`docs/architecture.md`](docs/architecture.md) — current diagrams (containers, deployment, components, ingestion, evaluation, simulation, optimizer, lifecycle, data model) and the API inventory; explanatory, not a contract.
- `docs/demo.md` — current demo script.
- `docs/labels.md` — outcome labels, the risk-engine score, and their assumptions.
- `docs/decisions.md`, `docs/backlog.md` — decisions and deferred work.
- `docs/research/` — historical research; not authoritative.
- `AGENTS.md` — operating rules for future changes.

### Non-goals

Auth, approval inbox, card-network/virtual cards/PO matching, multi-tenancy, outbox, retries, DLQ, snapshots, Redis, Kafka/RabbitMQ, an aggregate cube, 3M scale, mobile. ClickHouse is the analytics store, not a general-purpose store: policies stay in `db-control` and transactions in `db-ledger`. Ingestion events are not a run lifecycle: no run record, progress, or cancel.
