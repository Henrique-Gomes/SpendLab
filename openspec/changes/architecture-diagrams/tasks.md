# Tasks

## 1. Current architecture page

- [x] 1.1 Create `docs/architecture.md` with the current system context/container diagram and the deployment diagram (eight Compose services, host ports, internal ports, named volumes, four build targets); verify the names and ports against `docker-compose.yml` and `Dockerfile`.
- [x] 1.2 Add the component diagram (web pages plus the rewrite/proxy and service helpers, ledger intake/seed/publisher/health/reset, simopt consumer/policy API/simulation/evaluation/optimization/data summary/health/drain/reset, `packages/domain`, `packages/optimizer`, the ClickHouse client); verify the paths against the workspaces.

## 2. Flows and data model

- [x] 2.1 Add the ingestion data flow (ledger commit → pg-boss `TransactionCreated` v1 → ordered micro-batches → ClickHouse `policy_feature_rows` + `ingest_state` → `FINAL` reads → lag); verify it against the `ledger-ingestion` and `clickhouse-analytics` specs and the consumer.
- [x] 2.2 Add the evaluation flow, the simulation sequence, the optimizer sequence (target, measure, caps, minimum reductions), and the policy-version lifecycle; verify the evaluation order and the one-active lifecycle against the specs.
- [x] 2.3 Add the data model diagram across `db-ledger`, `db-control`, and ClickHouse; verify the relationships against `prisma/ledger`, `prisma/control`, and `apps/simopt/src/clickhouse/ddl.ts`, and confirm no `db-analytics` store appears as current.

## 3. Status honesty

- [x] 3.1 Label the implemented topology as current; add a clearly scoped historical section for the pre-split monolith (and the superseded Postgres-analytics variant) with links to the archived `split-ledger-and-simopt` and `adopt-clickhouse-analytics` changes.
- [x] 3.2 Point future options at `docs/backlog.md` and confirm no historical or future layout is drawn as current and no archived change is described as planned.

## 4. API inventory and OpenAPI

- [x] 4.1 Add the API inventory (owner, method, path, purpose, owning capability) for the web rewrites and proxy, the simopt endpoints — including the post-split `PATCH /api/policies/:id`, the hypothetical `POST /api/evaluate`, `/admin/drain`, `/admin/reset`, the data summary, and health — the ledger endpoints, and the ClickHouse bootstrap; verify it against the route modules.
- [x] 4.2 State the internal-API/OpenAPI-deferred rationale and the revisit trigger; record the Mermaid-diagram and OpenAPI decisions in `docs/decisions.md`.

## 5. Links and verification

- [x] 5.1 Link the page from `docs/README.md`, `README.md`, and the `AGENTS.md` map; verify the links resolve and that the page states it is explanatory and links the specs, schemas, and route sources.
- [x] 5.2 Inspect every Mermaid block for syntax and readability (standard diagram types, quoted labels); no SVG or build step.
- [x] 5.3 Run `openspec validate --all` and the link/route inventory check. No runtime tests are required for a docs-only change.

## Workflow follow-up

- The orchestrator archives this change after review and a green validation run.
- When a spec, schema, route, or Compose service changes, update the affected diagram and the inventory in the same change.
