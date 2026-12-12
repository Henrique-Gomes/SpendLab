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
| `apps/ledger` | Fastify transaction intake, deterministic seed loader, `TransactionCreated` v1 publisher, health, reset. | `db-ledger` |
| `apps/simopt` | Fastify ingestion consumer, policy CRUD, synchronous simulation, evaluation, and optimization, health, drain, reset. | `db-control`, `clickhouse`; connects to `db-queue` for queue operations only |

| Store | Contents |
| --- | --- |
| `db-ledger` (Postgres, host 5433) | Transactions and master data (departments, employees, merchants), seed metadata and fingerprint |
| `db-queue` (Postgres, host 5434) | The `pgboss` schema only; `TransactionCreated` v1 events |
| `db-control` (Postgres, host 5435) | Policies, policy versions, the active pointer, and outcome-label records |
| `clickhouse` (host 8123) | The analytics store: `policy_feature_rows` (one live row per delivered transaction) and `ingest_state` (the ingest watermark) |

`packages/domain` and `packages/optimizer` hold the pure code; npm workspaces connect the packages. The analytics engine is ClickHouse (`adopt-clickhouse-analytics` phases 1–3): the consumer writes `policy_feature_rows` and `ingest_state` in batches, every read uses `FINAL`, and the split's `db-analytics` Postgres service is gone from the runtime. Keep `prisma/analytics` and the `analytics-data` volume only for the verified rollback path (`docs/rollback-clickhouse.md`); do not reintroduce a runtime dependency on them.

## Hard rules

- Only the three deployables above. Do not add a service, a worker pool for simulation or optimization, or a second owner for a store without a change.
- Simulation and optimization are synchronous HTTP calls served by simopt. Results are response bodies. No run record, polling, progress, status endpoint, or cancel.
- Ingestion is fire-and-forget: the ledger commits, then publishes one `TransactionCreated` v1 event per transaction. No outbox, relay, automatic retries, DLQ, or backoff; a publish failure does not fail the request and loss is accepted. The consumer upserts by `transactionId` and reports a watermark and lag.
- `PolicyFeatureRow` is live: `transactionId` key, `asOf` + `featureVersion` cutoff. No snapshots, files, `datasetVersion`, READY/v2 promotion, or per-row versions.
- Outcome labels (`riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`) never enter `PolicyContext` or the evaluator. `riskScore` is a report-only decision-time input and is not read in this build. Labels may travel in the event payload, but only for metrics.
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
- `openspec/changes/split-ledger-and-simopt/` is the target topology; its delta specs are authoritative for the split until the change is archived.
- Validate with `openspec validate --all` before archiving.
- `docs/` is non-spec context: demo, decisions, backlog, and historical research. Never treat it as a contract.

## Status

The split is archived. `adopt-clickhouse-analytics` is in flight: phases 1–3 are done — the ClickHouse store and client, the batched consumer and `FINAL` reads, parity, reset, the Compose/init switch that removed `db-analytics` from the runtime, and the docs — and tasks 4.1–4.3 (the e2e update, the lint/typecheck/test/build/validate run, and the rollback verification) are done; only archiving remains. The rollback was verified in an isolated split-commit worktree: the Postgres adapter rebuilt 30,010 reference rows with fingerprint `63ada325…d7fb` and the documented metrics, and the delivered ClickHouse stack was left untouched — steps and evidence in `docs/rollback-clickhouse.md`. The code lives in the workspaces: `apps/web`, `apps/ledger`, `apps/simopt`, `packages/domain`, and `packages/optimizer`, with the ledger and control Prisma chains under `prisma/` (the analytics chain is rollback-only). There is no root `src/`, no root `prisma/schema.prisma`, and no single-app seed. Do not add code to the pre-split layout or reintroduce Prisma in the web app.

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
npm run db:generate              # ledger, control, and (rollback-only) analytics Prisma clients
npm run db:migrate               # the ledger and control runtime chains, in that order
npm run db:seed                  # ledger seed (alias of db:seed:ledger)
npm run db:seed:simopt           # baseline policy; after db:seed:ledger and a drain
npm run clickhouse:bootstrap     # create/verify the ClickHouse database, feature table, and ingest state (idempotent)
openspec list --specs
openspec validate --all
docker compose up --build
```

Per-store: `db:{generate,migrate}:{ledger,control,analytics}` and `db:seed:ledger`; the analytics chain is rollback-only and is never part of the runtime. Init order is fixed: migrate the ledger and control chains → bootstrap ClickHouse → `db:seed:ledger` → drain (`POST /admin/drain`) → `db:seed:simopt`; the one-shot `init` service runs exactly that. Reset (`POST /api/data/reset`) reseeds the ledger, drains synchronously, and restores the seeded baseline policy (`pv_baseline`), so drafts and activations are lost.

## Map

| Path | Contents |
| --- | --- |
| `apps/web` | Next.js UI, pages, components, rewrites, service fetch helpers; no Prisma or domain imports |
| `apps/ledger` | Fastify ledger: `POST /transactions`, seed loader, event publisher, health, reset |
| `apps/simopt` | Fastify API: ingestion consumer, policies, simulation, evaluation, optimization, drain, reset |
| `packages/domain` | Policy schema, evaluator, metrics, diff; pure and tested |
| `packages/optimizer` | Knobs, guarded coordinate hill climb |
| `prisma/ledger` | Ledger schema and migration chain |
| `prisma/control` | Control schema and migration chain |
| `prisma/analytics` | Analytics schema and migration chain |
| `scripts/e2e.ts` | Golden path against the composed stack: health via the proxy, orchestrated reset with its drain, baseline/draft replays, optimizer, activation, final baseline reset |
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
- Total spend $4,640,582.00; review rate 57.9%; bad approvals 11.8%; review cost $212,072.
- Fingerprint `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb`.
- Default optimizer (manual approvals, three default knobs): 7 evaluations, ~1–2s, 20.4% review, 5.8% bad approvals, 6.1% deny.
- The seed loads the ledger through the ingest path and publishes one event per transaction. The fingerprint is ledger-side; after a drain, analytics rows must match the reference feature rows.

## Local notes

- Compose: `db-ledger` 5433, `db-queue` 5434, `db-control` 5435, `clickhouse` 8123, and `web` 3000; ledger and simopt are internal services reached through Next rewrites and publish no host ports. `docker compose up --build` runs all eight services, including the one-shot `init` (~1 min on a clean volume with the ClickHouse store).
- Dockerfile: four targets (`init`, `web`, `ledger`, `simopt`) from one shared build stage. The web target uses `apps/web/.next/standalone/apps/web/server.js`; ledger and simopt ship `dist/server.js` plus their generated Prisma clients (simopt also needs the external `@clickhouse/client`); init carries the migrations, seeds, the ClickHouse bootstrap, `tsx`, and `curl`.
- Reset is orchestrated across ledger and simopt: purge the queue, truncate analytics, delete every non-baseline policy version and restore `pv_baseline`, truncate and reseed the ledger, republish, and drain synchronously (~2 min for 30k rows). Drafts and activations are lost; the seeded dataset and baseline policy come back.
- Local values live in `.env.example` (development defaults; loaded with `set -a; . ./.env.example; set +a`). Compose supplies its own values and never reads the file.
- The old async scaffold was deleted. Do not reintroduce `Run`, `RunDecision`, snapshots, or a worker for simulation and optimization.
- This machine's npm config omits dev dependencies; use `npm install --include=dev`.
