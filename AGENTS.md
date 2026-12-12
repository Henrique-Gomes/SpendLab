<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

# AGENTS

Operating manual for this repo. Read before changing code.

## Product

One demo org, one seeded dataset, versioned spend policies. The differentiator is the optimizer contract, not a sophisticated search algorithm.

## Topology

Three deployables over three Postgres stores and the ClickHouse analytics store. Ownership is strict: each product store has one owning service and no service reads another service's store directly. `db-queue` is transport only: the ledger enqueues and simopt consumes.

| Deployable | Role | Owns |
| --- | --- | --- |
| `apps/web` | Next.js UI only. No Prisma and no domain imports. Same-origin rewrites send `/api/*` to simopt and `/ledger/*` to the ledger. | — |
| `apps/ledger` | Fastify transaction intake, append-only outcome feedback (`POST /transactions/:id/outcomes`), deterministic seed loader, `TransactionCreated` and `OutcomeObserved` v1 publisher, health, reset. | `db-ledger` |
| `apps/simopt` | Fastify ingestion consumer for both event streams, policy CRUD, synchronous simulation, evaluation, and optimization over derived labels, health, drain, reset. | `db-control`, `clickhouse`; connects to `db-queue` for queue operations only |

| Store | Contents |
| --- | --- |
| `db-ledger` (Postgres, host 5433) | Transactions and master data (departments, employees, merchants), the authoritative `transaction_outcomes` observations, seed metadata and fingerprint |
| `db-queue` (Postgres, host 5434) | The `pgboss` schema only; `TransactionCreated` and `OutcomeObserved` v1 events |
| `db-control` (Postgres, host 5435) | Policies, policy versions, and the active pointer |
| `clickhouse` (host 8123) | The analytics store: `policy_feature_rows` (one live row per delivered transaction, no label columns), the derived `transaction_outcomes` replica, `ingest_state`, and `outcome_ingest_state` |

`packages/domain` and `packages/optimizer` hold the pure code; npm workspaces connect the packages. The analytics engine is ClickHouse (`adopt-clickhouse-analytics` phases 1–3): the consumer writes `policy_feature_rows`, the `transaction_outcomes` replica, and both watermarks in batches, every read uses `FINAL`, and the split's `db-analytics` Postgres service, schema, and volume are gone. Since `transaction-outcomes` (phases 1–5) the ledger's `transaction_outcomes` is the **source of truth** and the ClickHouse table is its **replica**: outcome labels are derived at read time (`deriveLabels`) from the replica plus each row's `occurredAt`, never stored on a feature row.

## Hard rules

- Only the three deployables above. Do not add a service, a worker pool for simulation or optimization, or a second owner for a store without a change.
- Simulation and optimization are synchronous HTTP calls served by simopt. Results are response bodies. No run record, polling, progress, status endpoint, or cancel.
- Ingestion is fire-and-forget: the ledger commits, then publishes one `TransactionCreated` v1 event per transaction and one `OutcomeObserved` v1 event per outcome. No outbox, relay, automatic retries, DLQ, or backoff; a publish failure does not fail the request and loss is accepted. The consumer upserts by `transactionId` / outcome id and reports two watermarks and two lags.
- Outcome observations are append-only: `db-ledger.transaction_outcomes` is the source of truth, `clickhouse.transaction_outcomes` a derived replica, and `POST /transactions/:id/outcomes` the only write path. No outcome edit, delete, bulk import, or per-policy outcome variant; a later observation changes the as-of label view only.
- `PolicyFeatureRow` is live: `transactionId` key, `asOf` + `featureVersion` cutoff. No snapshots, files, `datasetVersion`, READY/v2 promotion, or per-row versions. It carries policy inputs and the report-only risk-engine fields, and **no label columns**.
- Outcome labels (`riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`) never enter `PolicyContext`, the evaluator, or the policy config. They are derived at read time from the replica and used only by metrics, coverage, and optimizer scoring. `riskScore` is a report-only decision-time input and is not read in this build. `TransactionCreated` v1 carries no outcome labels.
- No auth, approval inbox, card networks, virtual cards, PO/ERP, multi-tenancy, Redis, Kafka/RabbitMQ, an aggregate cube, or 3M-scale work.
- The policy editor is a fixed form; no generic condition/rule builder.
- Activation is explicit: at most one active version per policy, and activating archives the previous active in one transaction.
- Optimizer accepts only a feasible candidate; accepting creates one draft, never activates.
- Keep the build deterministic: same seed + policy + feature version + analytics state → identical decisions.

## Stack

Next.js 16.5 App Router · React 19 · TypeScript strict · Fastify · Prisma 6 · Postgres 16 (three stores) · ClickHouse 26.8 · pg-boss · Tailwind 4 · Vitest · npm workspaces · Docker Compose.

## OpenSpec

- `openspec/specs/` is the behavior contract. Read the relevant capability before changing code.
- `openspec/changes/` holds planned changes. Start one with the `openspec-propose` skill; apply and archive with the matching skills.
- The split and ClickHouse changes are archived under `openspec/changes/archive/`; their specs are the current baseline.
- Validate with `openspec validate --all` before archiving.
- `docs/` is non-spec context: demo, decisions, backlog, and historical research. Never treat it as a contract.

## Status

Both the split and ClickHouse changes are archived. The runtime is web + ledger + simopt over `db-ledger`, `db-queue` (transport), `db-control`, and ClickHouse; the e2e, ClickHouse parity, and reset are verified. The delivered code lives in `apps/web`, `apps/ledger`, `apps/simopt`, `packages/domain`, and `packages/optimizer`, with the ledger and control Prisma chains under `prisma/`. The architecture and route inventory are in `docs/architecture.md`. There is no root `src/`, no root `prisma/schema.prisma`, and no single-app seed. Do not add code to the pre-split layout or reintroduce Prisma in the web app.

`transaction-outcomes` phases 1–5 are implemented and verified (source table and feedback endpoint, ClickHouse replica, seeded outcomes and derived labels, read surfaces, demo UI, e2e and docs); the change is not archived yet. The analytics is still ClickHouse only: there is no Postgres analytics store and no rollback path.

## Commands

Run everything from the repository root. Root scripts cover every workspace; the `db:*` commands delegate to the workspace that owns the store.

```bash
npm run dev                      # web UI dev server (:3000)
npm run start                    # web UI production server (:3000)
npm run dev:ledger               # ledger dev server (:4010)
npm run start:ledger             # ledger production server (:4010)
npm run dev:simopt               # simulator/optimizer dev server (:4020)
npm run start:simopt             # simulator/optimizer production server (:4020)
npm run build                    # production build: web + ledger + simopt
npm run lint                     # ESLint across every workspace and script
npm run typecheck                # tsc across every workspace
npm run test                     # Vitest across every workspace
npm run verify                   # lint + tests + production build
npm run e2e                      # golden path against the running stack (BASE_URL, default :3000)
npm run db:generate              # ledger and control Prisma clients
npm run db:migrate               # the ledger and control runtime chains, in that order
npm run db:seed                  # ledger seed (alias of db:seed:ledger)
npm run db:seed:simopt           # baseline policy; after db:seed:ledger and a drain
npm run clickhouse:bootstrap     # create/verify the ClickHouse database, feature table, and ingest state (idempotent)
openspec list --specs
openspec validate --all
docker compose up --build
```

Per-store: `db:{generate,migrate}:{ledger,control}` and `db:seed:ledger`. Init order is fixed: migrate the ledger and control chains → bootstrap ClickHouse → `db:seed:ledger` → drain (`POST /admin/drain`) → `db:seed:simopt`; the one-shot `init` service runs exactly that. Reset (`POST /api/data/reset`) reseeds the ledger, drains synchronously, and restores the seeded baseline policy (`pv_baseline`), so drafts and activations are lost.

## Map

| Path | Contents |
| --- | --- |
| `apps/web` | Next.js UI, pages, components, rewrites, service fetch helpers; no Prisma or domain imports |
| `apps/ledger` | Fastify ledger: `POST /transactions`, `POST /transactions/:id/outcomes`, seed loader (transactions and outcomes), `TransactionCreated`/`OutcomeObserved` publisher, health, reset |
| `apps/simopt` | Fastify API: ingestion consumer for both streams, policies, simulation, evaluation, optimization over derived labels, drain, reset |
| `packages/domain` | Policy schema, evaluator, metrics, diff, outcome labels (`deriveLabels`) and outcome generation; pure and tested |
| `packages/optimizer` | Knobs, guarded coordinate hill climb |
| `prisma/ledger` | Ledger schema (`Transaction`, `TransactionOutcome`, master data, `LedgerMeta`) and migration chain |
| `prisma/control` | Control schema and migration chain |
| `scripts/e2e.ts` | Golden path against the source stack: health via the proxy (both lanes), orchestrated reset with its drain, baseline/draft replays and the seeded label distribution, optimizer, activation, manual transaction, outcome feedback (source → replica → derived label), final baseline reset |
| `scripts/docker-init.sh` | One-shot Compose init: ledger and control migrations → ClickHouse bootstrap → ledger seed → drain → baseline policy |
| `docker-compose.yml` | Eight services: three Postgres stores, ClickHouse, ledger, simopt, one-shot init, web |
| `Dockerfile` | Four final targets (`web`, `ledger`, `simopt`, `init`) over one shared build |
| `.env.example` | Local store URLs, service URLs/ports, and the seed/drain order (development defaults, no secrets) |
| `openspec/specs/` | Current behavior contract, one spec per capability |
| `openspec/changes/` | Planned changes and archived baselines |
| `docs/` | Demo, decisions, backlog, historical research |
| [`docs/architecture.md`](docs/architecture.md) | Current Mermaid diagrams — containers, deployment, components, ingestion, evaluation, simulation, optimizer, policy lifecycle, data model — plus the API inventory. Explanatory: links the specs, schemas, and route sources; not a contract |

## Evaluation

1. Resolve limits; `amount > cap` = deny, `amount >= cap × (1 - nearCapPct)` = review.
2. Blocked categories = deny.
3. Time/merchant/velocity/duplicate/outlier rules add review.
4. Approved-vendor bypass suppresses time, country, and new-merchant reviews only.
5. Final action = max severity (`deny > review > allow`); every check is explained.
6. Outcome labels are used only by `computeMetrics` and optimizer scoring; the derived label is `bad`/`clean`/`unknown`, and the risk-engine score is never read by a rule.

## Optimizer

- Input: baseline config, selected knobs, one target, the bad-approval measure, target/min cuts, caps, seed, budgets.
- Target: `review_rate` (default, manual approvals), `bad_approvals`, `deny_rate`, or `review_cost`; bad approvals measured by `rate` (default) or `amount`.
- Search: train-only coordinate hill climb, step halving; it accepts a strict improvement in the selected target that passes every cap; top candidates validated at the end.
- Output: candidate config, metrics, the target, measure, caps, per-split target values and reductions, policy diffs, flips sample, feasibility, history.
- Caps: manual approvals +5% relative, bad approvals +5% relative on the selected measure, false rejections +1pp, denials +1pp.
- Minimum target reduction: 20% for review mode (`minReviewReduction`), 10% otherwise (`minObjectiveReduction`); `targetReviewReduction` is displayed only.
- Review cost is $12 per manual review + $2 per denial, in both the metrics and the cost target.
- Default knobs: after-hours, weekend, new-merchant toggles (3 changes).
- No result persistence; accept posts the config to `POST /api/policies/:id/versions`.

## Current seed

- 30,010 transactions; 107 employees; 207 merchants; 2025 window.
- 20,472 deterministic outcome observations in `transaction_outcomes`: 3,440 chargebacks, 1,960 audit findings, 15,072 manager overrides. Derived at the `2026-02-28` label date: 5,400 bad and 24,610 clean rows, 100% coverage.
- Total spend $4,640,582.00; review rate 57.9%; bad approvals 11.8%; review cost $212,072.
- Fingerprint `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb`.
- Default optimizer (manual approvals, three default knobs): 7 evaluations, ~1–2s, 20.4% review, 5.8% bad approvals, 6.1% deny.
- The seed loads the ledger through the ingest path and publishes one event per transaction, then appends the outcome observations through the feedback path and publishes one `OutcomeObserved` per observation. The fingerprint is ledger-side; after a drain, analytics rows must match the reference feature rows and the replica must match the source outcomes. Labels are a read-time view: one `deriveLabels` rule (as-of, then most severe, then latest of the deciding severity; 90-day maturity) joins the replica to each row's `occurredAt`.

## Local notes

- Compose: `db-ledger` 5433, `db-queue` 5434, `db-control` 5435, `clickhouse` 8123, and `web` 3000; ledger and simopt are internal services reached through Next rewrites and publish no host ports. `docker compose up --build` runs all eight services, including the one-shot `init` (~1 min on a clean volume with the ClickHouse store).
- Dockerfile: four targets (`init`, `web`, `ledger`, `simopt`) from one shared build stage. The web target uses `apps/web/.next/standalone/apps/web/server.js`; ledger and simopt ship `dist/server.js` plus their generated Prisma clients (simopt also needs the external `@clickhouse/client`); init carries the migrations, seeds, the ClickHouse bootstrap, `tsx`, and `curl`.
- Reset is orchestrated across ledger and simopt: purge both queues, truncate the feature rows, the outcome replica, and both watermarks, delete every non-baseline policy version and restore `pv_baseline`, truncate and reseed the ledger (transactions and outcomes), republish both streams, and drain synchronously (~30–35 s for the 30k/20k seed on the source stack). Drafts and activations are lost; the seeded dataset, its 20,472 source outcomes, and the baseline policy come back.
- Local values live in `.env.example` (development defaults; loaded with `set -a; . ./.env.example; set +a`). Compose supplies its own values and never reads the file.
- The old async scaffold was deleted. Do not reintroduce `Run`, `RunDecision`, snapshots, or a worker for simulation and optimization.
- This machine's npm config omits dev dependencies; use `npm install --include=dev`.
