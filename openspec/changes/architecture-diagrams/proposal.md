# Proposal

## Why

The architecture is explained across the README, specs, research notes, and the Prisma schema, but there is no single current diagram. The planned split and ClickHouse changes are harder to compare without pictures, and an interviewer or new contributor has to reconstruct the topology from prose.

## What Changes

- Add `docs/architecture.md` with committed Mermaid sources for:
  - the current system context and containers (browser, Next.js, Postgres, Compose `init`/`web`, volume);
  - the code components (pages, route handlers, domain, simulation, optimizer, Prisma, seed);
  - the evaluation flow, simulation sequence, optimizer sequence, and policy-version lifecycle;
  - the data model relationships and the local deployment topology;
  - a clearly labeled planned split/ClickHouse topology derived from the active changes.
- Add a current API-surface inventory (method, path, purpose, owning capability) to the architecture page.
- Link the page from `docs/README.md`, `README.md`, and the `AGENTS.md` map.
- Record the OpenAPI decision in `docs/decisions.md`.

## Explicit decision: no OpenAPI in this change

The API is internal: the Next.js UI and e2e script are the only clients, there are 11 route handlers with Prisma/domain-shaped payloads, and there is no generator or contract test in the stack. A hand-written OpenAPI document would be a second contract that drifts from the handlers, and the active split/ClickHouse changes would move the service boundary. The architecture page will carry a route inventory instead. Revisit OpenAPI when an external consumer, generated client, or contract test exists; at that point generate it from the request schemas and own it at the service boundary.

## Capabilities

### New Capabilities

- `architecture-documentation`: committed, text-based architecture diagrams, current/planned separation, API inventory, and source-of-truth maintenance rules.

### Modified Capabilities

None. The diagrams describe existing behavior; they do not change runtime contracts.

## Impact

- `docs/architecture.md` (new), `docs/README.md`, `README.md`, `docs/decisions.md`, and the `AGENTS.md` map.
- No application, schema, API, or build changes; no SVG generation or diagram tooling.
- `openspec validate --all` validates the documentation capability; diagram rendering is checked manually.
