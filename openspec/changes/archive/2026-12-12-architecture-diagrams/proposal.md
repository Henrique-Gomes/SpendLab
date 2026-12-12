# Proposal

## Why

The architecture is explained across the README, the specs, `AGENTS.md`, the Prisma schemas, and the
research notes, but there is no single current diagram. The reader most affected is an interviewer or
a new contributor: they have to rebuild the topology from prose, and the prose is split between the
current tree and two changes that have since landed.

The topology also moved twice while this change sat open. `split-ledger-and-simopt` and
`adopt-clickhouse-analytics` are both **implemented and archived**, so what this change originally
called "planned" is the current system: web + ledger + simopt, three Postgres stores
(`db-ledger`, `db-queue` as queue transport only, `db-control`), the ClickHouse analytics store
(`policy_feature_rows` + `ingest_state`), the one-shot `init`, and the four Dockerfile build targets.
The pre-split monolith and the Postgres-analytics split are history, not a plan. A page that still
draws the split and ClickHouse as future work would be wrong in the other direction.

## What Changes

- Add `docs/architecture.md` with committed Mermaid sources for:
  - the **current** system context and containers (browser, web, ledger, simopt, the three Postgres
    stores, ClickHouse, one-shot `init`);
  - the **current** local deployment: eight Compose services, published and internal ports, named
    volumes, and the four `Dockerfile` build targets;
  - the **current** code/components: web pages and the rewrite/proxy, ledger intake seed and
    publisher, simopt consumer and API, the domain/optimizer packages, and the ClickHouse client;
  - the ingestion data flow: ledger commit → pg-boss `TransactionCreated` v1 → simopt consumer
    (ordered micro-batches) → ClickHouse `policy_feature_rows` + `ingest_state` → `FINAL` reads;
  - the evaluation flow, the simulation sequence, the optimizer sequence (with the current target,
    measure, caps, and minimum reductions), and the policy-version lifecycle;
  - the data model relationships across `db-ledger`, `db-control`, and ClickHouse.
- Label the historical pre-split monolith as **historical** (with a link to the archived changes)
  and point **future** options at `docs/backlog.md`. Neither is drawn as current.
- Add the current API inventory (owner, method, path, purpose, owning capability): the web rewrites,
  the simopt endpoints including `PATCH /api/policies/:id`, the hypothetical `POST /api/evaluate`,
  `/admin/drain`, `/admin/reset`, the data summary, and health; the ledger endpoints; and the
  ClickHouse bootstrap command.
- Link the page from `docs/README.md`, `README.md`, and the `AGENTS.md` map.
- Record the Mermaid-diagrams and OpenAPI-deferral decisions in `docs/decisions.md`.

## Explicit decision: no OpenAPI in this change

The API is internal. The Next.js UI (through the same-origin rewrites) and `scripts/e2e.ts` are the
only clients; the surface is three HTTP endpoints on the ledger and fifteen on simopt; the payloads
are domain-shaped (policy configs, feature rows, optimizer results); and the repository has no
generator, linter, or contract test for a machine-readable spec. A hand-written OpenAPI document
would be a second contract that drifts from the route handlers, and the service boundary that would
own it has just finished moving.

The architecture page carries a route inventory instead, and the inventory must be updated in the
same change as any route change. Revisit OpenAPI when an external consumer, a generated client, or a
contract test exists; at that point generate the document from the request schemas at the boundary
that owns them (simopt for the product API) rather than maintaining a static file by hand.

## Capabilities

### New Capabilities

- `architecture-documentation`: committed, text-based architecture diagrams; an explicit
  current/historical/future separation; the API inventory; and the source-of-truth maintenance rules.

### Modified Capabilities

None. The diagrams describe existing behavior; they do not change runtime contracts.

## Impact

- `docs/architecture.md` (new), `docs/README.md`, `README.md`, `docs/decisions.md`, and the
  `AGENTS.md` map.
- No application, schema, API, Compose, or build changes; no SVG generation or diagram tooling.
- `openspec validate --all` validates the documentation capability; Mermaid rendering is checked by
  inspection/preview, not by a build step.
