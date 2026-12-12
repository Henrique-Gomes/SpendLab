# Design

## Context

See `proposal.md` — Why. The implemented system is three deployables (`apps/web`, `apps/ledger`,
`apps/simopt`) over three Postgres stores (`db-ledger`, `db-queue` as queue transport only,
`db-control`) and the ClickHouse analytics store (`policy_feature_rows`, `ingest_state`), with a
one-shot `init` service and four Dockerfile build targets (`web`, `ledger`, `simopt`, `init`).
Compose runs eight services; `web` is the only product entry point (`:3000`) and proxies `/api/*` to
simopt and `/ledger/*` to the ledger through `next.config.ts` rewrites.

`split-ledger-and-simopt` and `adopt-clickhouse-analytics` are archived. The pre-split monolith (one
Next.js app, one Postgres, eleven `app/api/**` handlers) and the split's Postgres-analytics variant
(`db-analytics`) are historical: the first was replaced by the split, the second by the ClickHouse
swap. `docs/` is explanatory context; `openspec/specs/` is authoritative.

## Goals / Non-Goals

**Goals:**

- One current architecture page that is useful without reading the research notes.
- Diagrams that are text-diffable and need no build step.
- A clear boundary between the current topology, the historical layouts, and future options.
- A low-maintenance API inventory instead of a drifting machine-readable spec.

**Non-Goals:**

- No OpenAPI document, generated client, or contract test in this change.
- No SVG, Draw.io, or diagram CLI/build pipeline.
- No runtime, API, schema, seed, Compose, or evaluation changes.
- No re-planning of the split or the ClickHouse swap: both are implemented and archived, and the
  page records them as history with a link to their archived changes.

## Decisions

### One Markdown page with Mermaid blocks

Use `docs/architecture.md` with `flowchart`, `sequenceDiagram`, `stateDiagram-v2`, and `erDiagram`
blocks. Mermaid is readable in GitHub and most editors, reviews as a text diff, and needs no image
export. A generated SVG would add a build artifact and a drift point.

Alternatives: hand-maintained SVG (hard to review); Draw.io files (binary-ish, external tool); a docs
site generator (more infrastructure than the repo needs).

### Diagram set and source mapping

| Diagram | Shows | Source |
| --- | --- | --- |
| System context/containers | Browser → web → ledger/simopt → the three Postgres stores + ClickHouse; `init` | `docker-compose.yml`, `apps/*/src/server.ts`, `AGENTS.md` |
| Deployment | The eight Compose services, host ports `3000`/`5433`/`5434`/`5435`/`8123`, internal `4010`/`4020`, named volumes, the four `Dockerfile` targets, and the start order | `docker-compose.yml`, `Dockerfile`, `scripts/docker-init.sh` |
| Components | Web pages and the rewrite/proxy and service helpers; ledger intake, seed, publisher, health, reset; simopt consumer, policies, sim/evaluate/optimize, data summary, health, drain/reset, ClickHouse client; `packages/domain`, `packages/optimizer`; the Prisma chains | `AGENTS.md` map, `apps/**/src/**` |
| Ingestion data flow | Ledger commit → pg-boss `TransactionCreated` v1 → ordered micro-batches → recomputed feature rows + watermark → `FINAL` reads → lag | `ledger-ingestion`, `clickhouse-analytics`, `apps/simopt/src/ingest/` |
| Evaluation flow | Four limits, blocked categories, seven rule reviews, approved-vendor suppression, max severity, twelve checks | `policy-evaluation`, `packages/domain/src/evaluator.ts` |
| Simulation sequence | Version + `asOf`/`featureVersion` → `FINAL` feature rows → evaluator → metrics + compact decisions + flips + pipeline state | `policy-simulation`, `apps/simopt/src/sim/` |
| Optimizer sequence | Baseline + matured labeled rows → train-only hill climb → caps → result → accept-as-draft | `policy-optimization`, `packages/optimizer/src/search.ts` |
| Lifecycle | Draft → active → archived; one active version; reset restores `pv_baseline` | `policy-management` |
| Data model | `Department`/`Employee`/`Merchant`/`Transaction`/`LedgerMeta`, `Policy`/`PolicyVersion`, and the derived ClickHouse tables | `prisma/ledger`, `prisma/control`, `apps/simopt/src/clickhouse/ddl.ts` |
| Historical pre-split | The pre-split monolith (one Next.js app, one Postgres, eleven `app/api/**` handlers) as history | archived `split-ledger-and-simopt` proposal/design |

Alternatives: one giant diagram (unreadable); a diagram per capability (fragmentation); no ER diagram
(schema relationship questions remain); no historical diagram (the "where did the monolith go?"
question stays unanswered).

### Current, historical, and future are three explicit sections

The page opens with the current topology and keeps it unlabelled-by-default, then has a scoped
**Historical** section and a scoped **Future options** note. The historical section carries a banner
naming the archived changes (`openspec/changes/archive/2026-12-12-split-ledger-and-simopt`,
`.../2026-12-12-adopt-clickhouse-analytics`) and states that the layouts it draws are no longer
running. The future note points at `docs/backlog.md` and names no diagram, so nothing future-looking
is drawn as a topology.

Alternatives: only current diagrams (the reader cannot place the archived changes); a "planned"
section kept from the original draft (wrong — the plans shipped); status badges on every node (too
easy to misread).

### API inventory instead of OpenAPI

The page lists every endpoint with owner, method, path, purpose, and owning capability: the three web
rewrite rules, fifteen simopt endpoints, three ledger endpoints, and the ClickHouse bootstrap command.
OpenAPI is deferred because the API is internal (the web UI and `scripts/e2e.ts` are the only
clients), the payloads are domain-shaped, a hand-written spec would drift, no generator or validator
exists in the stack, and the service boundary that would own the document has only just settled. The
revisit trigger is explicit: an external consumer, a generated client, or a contract test — then
generate the document from the request schemas at the boundary, not by hand.

Alternatives: a static `docs/openapi.yaml` now (drift); zod-to-openapi inside simopt (a new
dependency and build step before any consumer exists); spec-first handlers (a route rewrite with no
current consumer).

### Maintenance rule

The page is explanatory, not a contract. Every current diagram links its authoritative source: the
spec, the Prisma schema or the ClickHouse DDL, and the route module. When a spec, schema, route, or
Compose service changes, the same change updates the affected diagram and the inventory. Mermaid
rendering is a manual visual check; `openspec validate --all` checks the documentation delta.

## Risks / Trade-offs

- **Diagram drift** → source links and the "update in the same change" rule; the diagrams stay
  intentionally high-level and name files rather than every symbol.
- **Mermaid rendering differences** → standard diagram types and quoted labels only; no experimental
  features; review the rendered page in a Markdown preview.
- **Status confusion after the archives** → the current/historical/future split with explicit banners
  and links to the archived changes.
- **API inventory drift** → the inventory names the route module it came from, so the check is a diff
  against `apps/ledger/src/**/routes.ts` and `apps/simopt/src/**/routes.ts`.
- **Docs read as a spec** → the page states in its opening that specs and schema are authoritative.

## Migration Plan

1. Revise this change's artifacts to the implemented topology (current/historical/future).
2. Create `docs/architecture.md` with the current diagrams, then the historical and future sections.
3. Add the API inventory and the OpenAPI-deferred note.
4. Link the page from `docs/README.md`, `README.md`, and the `AGENTS.md` map; add the decision rows.
5. Inspect the Mermaid blocks and run `openspec validate --all` plus the link/route inventory check.
6. No application or schema changes; rollback is a docs revert.
